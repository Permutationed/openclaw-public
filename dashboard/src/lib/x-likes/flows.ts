import { getAudit } from "@/lib/audit-log";
import {
  type FlowResult,
  type FlowStep,
  nowIso,
  timeStep,
} from "@/lib/flows/_base";
import { withLock } from "@/lib/x/locks";
import {
  addKbEntries,
  appendDraft,
  appendNewLikes,
  findNewestLikeId,
  GENERATION_LOCK_KEY,
  newId,
  readDrafts,
  readIncludedKb,
  readSettings,
} from "./store";
import { LikesScrapeError, stampScrapedAt, scrapeLikedTweets } from "./scraper";
import { clampN, generateDrafts } from "./h100-client";
import { filterDrafts } from "./filters";

/**
 * Two scheduler-driven flows for the VOICE pipeline.
 */

const SCRAPER_PROGRESS_LOG_EVERY = 5;

// ──────────────────────── x-likes-poll (every 6h) ────────────────────────

export interface PollLikesArgs {
  /** Cap scrolls — useful for the initial all-time scrape vs incremental. */
  maxScrolls?: number;
  /** Skip the sinceTweetId optimization (force a full re-walk). */
  fullScan?: boolean;
}

export async function pollAndImportLikes(
  args: PollLikesArgs = {},
): Promise<FlowResult<{ scraped: number; imported: number }>> {
  const startedAt = nowIso();
  const steps: FlowStep[] = [];
  let scraped = 0;
  let imported = 0;

  // Compute incremental anchor from the *newest* known tweet, not the last
  // row of the append-only file. Tweet IDs are Snowflake-ordered, so the
  // largest numeric ID is the most recent (fixes A5-11).
  const sinceStep = await timeStep(steps, "compute-since-id", async () => {
    const sinceId = args.fullScan ? undefined : await findNewestLikeId();
    return { ok: true, data: sinceId, detail: sinceId ?? "(none — full scrape)" };
  });
  const sinceId = sinceStep.data as string | undefined;

  // Scrape can throw LikesScrapeError when X is logged out / hostile.
  // Catch it explicitly and surface as ok:false (fixes A5-9).
  const scrapeStep = await timeStep(steps, "scrape-likes", async () => {
    let lastLogged = 0;
    try {
      const cards = await scrapeLikedTweets({
        sinceTweetId: sinceId,
        maxScrolls: args.maxScrolls,
        onProgress: (info) => {
          if (info.scrolls - lastLogged >= SCRAPER_PROGRESS_LOG_EVERY) {
            lastLogged = info.scrolls;
            recordAudit("x-likes-poll", `progress: ${info.scrolls} scrolls, ${info.collected} collected`);
          }
        },
      });
      scraped = cards.length;
      return {
        ok: true,
        data: cards,
        detail: `scraped ${cards.length} tweet card(s)`,
      };
    } catch (err) {
      if (err instanceof LikesScrapeError) {
        return {
          ok: false,
          error: `scrape failed (likely logged out): ${err.message}${err.screenshotPath ? ` [screenshot=${err.screenshotPath}]` : ""}`,
          detail: "no cards on /i/likes",
        };
      }
      throw err;
    }
  });

  if (!scrapeStep.ok) {
    const finishedAt = nowIso();
    return {
      ok: false,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps,
      error: scrapeStep.error,
      data: { scraped: 0, imported: 0 },
    };
  }

  const cards = scrapeStep.data as Awaited<ReturnType<typeof scrapeLikedTweets>> | undefined;

  if (!cards || !cards.length) {
    const finishedAt = nowIso();
    return {
      ok: true,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps,
      data: { scraped: 0, imported: 0 },
    };
  }

  const persistStep = await timeStep(steps, "persist-likes", async () => {
    const fresh = await appendNewLikes(stampScrapedAt(cards));
    return {
      ok: true,
      data: fresh,
      detail: `${fresh.length} new like(s) appended`,
    };
  });

  const fresh = (persistStep.data as Awaited<ReturnType<typeof appendNewLikes>> | undefined) ?? [];

  await timeStep(steps, "import-into-kb", async () => {
    // Bulk-import: one read of kb.jsonl + one filtered append-burst,
    // instead of N read-modify cycles for N likes (was O(N²) for the
    // first all-time scrape).
    const now = new Date().toISOString();
    const candidates = fresh.map((like) => ({
      id: newId(),
      tweetId: like.tweetId,
      text: like.text,
      authorHandle: like.authorHandle,
      source: "like" as const,
      status: "included" as const,
      addedAt: now,
    }));
    const added = await addKbEntries(candidates);
    imported = added.length;
    return { ok: true, detail: `${imported} new KB entries` };
  });

  recordAudit(
    "x-likes-poll",
    `scraped=${scraped} imported=${imported} (since=${sinceId ?? "none"})`,
  );

  const finishedAt = nowIso();
  return {
    ok: steps.every((s) => s.ok),
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    steps,
    data: { scraped, imported },
  };
}

// ──────────────────────── x-drafts-generate (daily) ────────────────────────

export interface GenerateDraftsArgs {
  /** Force generation even if pending count is above the skip threshold. */
  force?: boolean;
  /** How many drafts to request from the model per run (capped by clampN). */
  n?: number;
  /** If pending drafts ≥ this, skip the run (queue is full enough). */
  skipIfPendingAtLeast?: number;
}

const DEFAULT_N = 20;
const DEFAULT_SKIP_AT = 8;

/**
 * Generate drafts under a single flow-level lock so concurrent runs can't
 * both pass `skipIfPendingAtLeast` and both append (fixes A5-7). The lock
 * also ensures we re-read settings just before persist (closes A5-6 race
 * with the off-toggle).
 */
export async function generateAndAppendDrafts(
  args: GenerateDraftsArgs = {},
): Promise<FlowResult<{ requested: number; kept: number; rejected: number }>> {
  return withLock(GENERATION_LOCK_KEY, () => doGenerate(args));
}

async function doGenerate(
  args: GenerateDraftsArgs,
): Promise<FlowResult<{ requested: number; kept: number; rejected: number }>> {
  const startedAt = nowIso();
  const steps: FlowStep[] = [];
  let requested = 0;
  let kept = 0;
  let rejected = 0;

  // VOICE OFF is an absolute kill switch — `force` only overrides the
  // pending-cap check, NOT the enabled toggle. The UI button
  // is also `disabled` when VOICE is off, but a direct API call could still
  // hit this path with `force: true`.
  const initialSettings = await readSettings();
  if (!initialSettings.enabled) {
    const finishedAt = nowIso();
    steps.push({
      label: "voice-disabled-check",
      ok: true,
      ms: 0,
      detail: "VOICE is OFF — skipping generation (force does not override the kill switch)",
    });
    return {
      ok: true,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps,
      data: { requested: 0, kept: 0, rejected: 0 },
    };
  }

  // Read drafts ONCE — both the pending-cap check and the dedup filter
  // need it. Was previously two reads of the same file.
  const skipAt = args.skipIfPendingAtLeast ?? DEFAULT_SKIP_AT;
  const allDraftsBefore = await readDrafts();
  const pending = allDraftsBefore.filter((d) => d.status === "pending");
  if (pending.length >= skipAt && !args.force) {
    const finishedAt = nowIso();
    steps.push({
      label: "queue-full-check",
      ok: true,
      ms: 0,
      detail: `pending=${pending.length} ≥ ${skipAt} — skipping`,
    });
    return {
      ok: true,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps,
      data: { requested: 0, kept: 0, rejected: 0 },
    };
  }

  const corpusStep = await timeStep(steps, "load-corpus", async () => {
    const c = await readIncludedKb();
    return {
      ok: c.length > 0,
      data: c,
      detail: `${c.length} included KB entries`,
      error: c.length === 0 ? "corpus empty — add tweets to KB first" : undefined,
    };
  });
  const corpus = corpusStep.data as Awaited<ReturnType<typeof readIncludedKb>> | undefined;
  if (!corpus || corpus.length === 0) {
    const finishedAt = nowIso();
    return {
      ok: false,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps,
      error: "corpus empty",
      data: { requested: 0, kept: 0, rejected: 0 },
    };
  }

  const n = clampN(args.n, DEFAULT_N);
  const genStep = await timeStep(steps, "generate", async () => {
    requested = n;
    const r = await generateDrafts({ n, corpus });
    if (r.errors.length && r.drafts.length === 0) {
      return { ok: false, error: r.errors.join("; "), detail: "all calls failed" };
    }
    return {
      ok: true,
      data: r.drafts.map((d) => d.text),
      detail: `${r.drafts.length}/${n} returned${r.errors.length ? ` (${r.errors.length} errors)` : ""}`,
    };
  });

  const rawDrafts = (genStep.data as string[] | undefined) ?? [];

  const filterStep = await timeStep(steps, "filter", async () => {
    // Reuse the drafts list captured at the top of doGenerate — saves
    // a second read of the same file. Pending texts are stable enough
    // for dedup purposes within the few seconds of one generation run.
    const pendingTexts = pending.map((d) => d.text);
    const report = filterDrafts(rawDrafts, pendingTexts);
    rejected = report.rejected.length;
    return {
      ok: true,
      data: report.kept,
      detail: `${report.kept.length} kept, ${report.rejected.length} dropped`,
    };
  });

  const accepted = (filterStep.data as string[] | undefined) ?? [];

  await timeStep(steps, "persist-drafts", async () => {
    // Re-read settings under the same flow-level lock right before persist,
    // so a toggle-off that landed mid-generation aborts cleanly without
    // appending the just-generated drafts (fixes A5-6). VOICE OFF is
    // absolute here too — `force` does not override.
    const finalSettings = await readSettings();
    if (!finalSettings.enabled) {
      return {
        ok: true,
        data: 0,
        detail: "VOICE was toggled OFF mid-run — discarding generated drafts",
      };
    }
    for (const text of accepted) {
      await appendDraft({
        id: newId(),
        text,
        status: "pending",
        createdAt: new Date().toISOString(),
      });
      kept += 1;
    }
    return { ok: true, detail: `${kept} draft(s) appended` };
  });

  recordAudit(
    "x-drafts-generate",
    `requested=${requested} kept=${kept} rejected=${rejected}`,
  );

  const finishedAt = nowIso();
  return {
    ok: steps.every((s) => s.ok),
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    steps,
    data: { requested, kept, rejected },
  };
}

// ──────────────────────── audit helper ────────────────────────

function recordAudit(flow: string, message: string): void {
  try {
    getAudit().record({
      id: `${flow}:${Date.now()}`,
      sessionId: flow,
      parentId: null,
      timestamp: new Date().toISOString(),
      actor: "agent",
      actionType: "decision",
      text: `[${flow}] ${message}`,
      raw: { flow, message },
    });
  } catch {
    /* swallow — audit failure shouldn't break the flow */
  }
}
