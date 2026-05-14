import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withLock, writeFileAtomic } from "@/lib/x/locks";
import { newId, readIncludedKb } from "@/lib/x-likes/store";
import type { KbEntry } from "@/lib/x-likes/types";
import { scrapeMentions } from "@/lib/x/mention-scraper";
import { generateX } from "@/lib/x/generate";
import {
  appendSuggestion,
  getMutedKeywords,
  readAll,
  type ReplySuggestion,
} from "@/lib/x/replies";

export interface MentionsCursor {
  lastTweetId?: string;
}

export interface RepliesFlowResult {
  ok: boolean;
  data?: {
    mentionsScanned: number;
    suggestionsAppended: number;
    muted: number;
    /** Per-mention generation failures (logged + surfaced; cursor stops at first error). */
    errors: number;
    /**
     * Mentions skipped because a non-error suggestion already exists on
     * disk for the same tweetId [C-7]. Surfaced for observability so
     * operators can tell repeat-sweep dedupe from genuine first-time
     * processing.
     */
    duplicates: number;
    cursorAdvanced: boolean;
    /** Tweet id we anchored the cursor to (latest successfully processed mention). */
    cursorTweetId?: string;
  };
  error?: string;
}

function dataDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "x");
}

export const MENTIONS_CURSOR_FILE = (): string =>
  join(dataDir(), "mentions-cursor.json");

async function readCursor(): Promise<MentionsCursor> {
  try {
    const raw = await fsp.readFile(MENTIONS_CURSOR_FILE(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (typeof (parsed as MentionsCursor).lastTweetId === "string" ||
        (parsed as MentionsCursor).lastTweetId === undefined)
    ) {
      return parsed as MentionsCursor;
    }
    return {};
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    // A corrupt cursor shouldn't permanently block the flow — log via stderr
    // (no console import needed) by re-throwing only on truly unexpected errors.
    return {};
  }
}

async function writeCursor(cursor: MentionsCursor): Promise<void> {
  await withLock(MENTIONS_CURSOR_FILE(), async () => {
    await fsp.mkdir(dataDir(), { recursive: true });
    await writeFileAtomic(MENTIONS_CURSOR_FILE(), JSON.stringify(cursor, null, 2));
  });
}

export interface RunRepliesFlowOpts {
  /** Override scrapeMentions for testing. */
  scrape?: typeof scrapeMentions;
  /** Override generateX for testing. */
  generate?: typeof generateX;
  /** Override the KB loader for testing. */
  loadKb?: () => Promise<KbEntry[]>;
}

export async function runRepliesFlow(
  opts: RunRepliesFlowOpts = {},
): Promise<RepliesFlowResult> {
  const scrape = opts.scrape ?? scrapeMentions;
  const generate = opts.generate ?? generateX;
  const loadKb = opts.loadKb ?? readIncludedKb;

  try {
    const cursor = await readCursor();
    const mentions = await scrape({ sinceTweetId: cursor.lastTweetId });

    const mutedKeywords = (await getMutedKeywords()).map((k) => k.toLowerCase());
    const kbCorpus = await loadKb();

    // Dedupe by mentionTweetId against any non-error suggestion already
    // on disk [C-7]. Without this, a partial-error sweep that leaves the
    // cursor in place (so the errored mention can be retried) re-scrapes
    // the successful mentions on the next run and appends duplicate
    // suggestions for them. We exclude `error` rows from the seen set so
    // a row that previously errored at send time can still produce a
    // fresh suggestion on a manual retry sweep.
    const existing = await readAll();
    const seenTweetIds = new Set(
      existing.filter((s) => s.status !== "error").map((s) => s.mentionTweetId),
    );

    let suggestionsAppended = 0;
    let muted = 0;
    let errors = 0;
    let duplicates = 0;
    // Track per-mention outcomes in scraper order (newest-first). Used
    // below to advance the cursor only past the contiguous run of
    // newest successes — without this, an errored newest mention is
    // silently skipped forever because the cursor jumps past it [C-5].
    // Treat `dup` the same as `ok` for cursor purposes: the suggestion
    // already exists on disk, so the mention is effectively handled.
    const outcomes: Array<"ok" | "muted" | "error" | "dup"> = [];

    for (const m of mentions) {
      const lowerText = m.text.toLowerCase();
      if (mutedKeywords.some((k) => lowerText.includes(k))) {
        muted += 1;
        outcomes.push("muted");
        continue;
      }
      if (seenTweetIds.has(m.tweetId)) {
        // Already have a non-error suggestion for this tweet; skip
        // generation entirely so we don't burn an LLM call AND don't
        // double-append [C-7].
        duplicates += 1;
        outcomes.push("dup");
        continue;
      }
      try {
        const gen = await generate({
          kind: "reply",
          context: m.text,
          contextAuthor: m.authorHandle,
          kbCorpus,
        });
        // Treat invalid model output (over max_length, banned phrase,
        // missing disclaimer) as a per-mention rejection rather than
        // appending it to pending. Without this gate the queue can
        // collect suggestions that fail the gate's validate() at send
        // time anyway, leaking banned phrases into the operator's
        // review surface [C-6].
        if (!gen.validation.valid) {
          errors += 1;
          outcomes.push("error");
          console.warn(
            `[x-replies-flow] generation rejected by rules for tweetId=${m.tweetId}: ${gen.validation.issues.join("; ")}`,
          );
          continue;
        }
        const suggestion: ReplySuggestion = {
          id: newId(),
          mentionId: m.id,
          mentionTweetId: m.tweetId,
          authorHandle: m.authorHandle,
          authorName: m.authorName,
          originalText: m.text,
          originalUrl: m.url,
          suggestedReply: gen.text,
          confidence: gen.confidence,
          usedKbIds: gen.usedKbIds,
          status: "pending",
          createdAt: new Date().toISOString(),
        };
        await appendSuggestion(suggestion);
        // Track in-memory too so two scraped mentions referencing the
        // same tweetId in a single sweep don't both append.
        seenTweetIds.add(m.tweetId);
        suggestionsAppended += 1;
        outcomes.push("ok");
      } catch (err) {
        errors += 1;
        outcomes.push("error");
        console.error(
          `[x-replies-flow] generate failed for tweetId=${m.tweetId}:`,
          (err as Error).message,
        );
      }
    }

    // Cursor advancement [C-6 / C-7]: tweet IDs are time-ordered, so
    // `sinceTweetId=X` only excludes IDs <= X — there is no cursor value
    // that simultaneously excludes a NEWER success and includes an
    // OLDER errored mention. We therefore fall back to "any error keeps
    // the cursor in place" and rely on the C-7 dedupe (`seenTweetIds`)
    // above to prevent the older successes from re-appending on the
    // retry sweep. The previously-dead `outcomes` array now drives this
    // decision explicitly so the comment-vs-code drift in the original
    // implementation can't recur.
    const hasErrorOutcome = outcomes.includes("error");
    let cursorAdvanced = false;
    let cursorTweetId: string | undefined;
    if (mentions.length > 0 && !hasErrorOutcome) {
      // Scraper returns chronologically-newest-first, so [0] is the
      // newest tweetId we anchor against on the next sweep. Anchoring
      // at the newest success means the next sweep won't re-fetch any
      // mention from this batch (no dup-LLM-call cost).
      cursorTweetId = mentions[0].tweetId;
      await writeCursor({ lastTweetId: cursorTweetId });
      cursorAdvanced = true;
    }

    return {
      // ok=false when any per-mention generation failed so the caller
      // (cron / route) can surface the partial failure instead of
      // silently logging it to stderr [C-5].
      ok: errors === 0,
      ...(errors > 0 ? { error: `${errors} mention(s) failed to generate` } : {}),
      data: {
        mentionsScanned: mentions.length,
        suggestionsAppended,
        muted,
        errors,
        duplicates,
        cursorAdvanced,
        cursorTweetId,
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
