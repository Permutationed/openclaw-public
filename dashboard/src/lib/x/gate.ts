import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import { authorHandleFromUrl, sendX, tweetIdFromUrl } from "@/lib/channels/x";
import { sendXViaBrowser } from "@/lib/channels/x-browser";
import { requestApproval } from "@/lib/approval-bridge";
import { validate, loadRules, type Rules } from "@/lib/x/rules";
import { loadMode, isPaused, type Pipeline, type GateMode, type XSender } from "@/lib/x/mode";
import { getAudit } from "@/lib/audit-log";
import { withLock } from "@/lib/x/locks";
import {
  appendJsonlLine,
  readJsonlFile,
  rewriteJsonlAtomic,
} from "@/lib/jsonl-store";
import { withQueueLock } from "@/lib/pacer/queue";
import { acquireCrossProcessLock } from "@/lib/cross-process-lock";

/** Lock path for cross-process serialization of the X gate claim. */
const GATE_LOCK_PATH = join(env.HOME, ".openclaw", "dashboard", "x-gate.lock");

/**
 * Test-only export: acquire the cross-process gate lock and return the release
 * function. Lets tests verify the lock path without exercising the full claim.
 * @internal
 */
export async function __acquireGateLockForTest(): Promise<() => Promise<void>> {
  return acquireCrossProcessLock(GATE_LOCK_PATH);
}

/**
 * Allowed sender vendors. Anything outside this set should fail closed —
 * a typo in `X_SENDER` env var should not silently route through a default
 *.
 */
const VALID_VENDORS = new Set<XSender>(["postiz", "browser"]);

/**
 * Serializes runAutoPost so concurrent auto-post calls share a consistent
 * view of `sent.jsonl` for cap enforcement. Without this, two parallel
 * sends can both pass the cap check before either records a sent row
 *. Lock key is independent of the queue mutex so
 * it doesn't conflict with inner queue rewrites.
 */
const RUN_AUTOPOST_LOCK = "x-run-autopost";

export interface XQueueItem {
  id: string;
  recipient: string;
  body: string;
  vendor: string;
  kind: "post" | "reply";
  replyToUrl?: string;
  status: "queued" | "sent" | "error" | "denied" | "pending_approval" | "sending";
  createdAt: string;
  sentAt?: string;
  errorMessage?: string;
  postizPostId?: string;
  /** When sent via the browser sender, the canonical posted tweet URL. */
  postedUrl?: string;
  /** When sent via the browser sender, the tweet ID parsed from postedUrl. */
  postedTweetId?: string;
}

export interface GateOutcome {
  outcome:
    | "draft_kept"
    | "auto_sent"
    | "auto_failed"
    | "approved_sent"
    | "denied"
    | "paused"
    | "pending_approval";
  item: XQueueItem;
  modeUsed: GateMode;
  message?: string;
}

// Gate, pacer, and `/api/channels/x/queue` all mutate `queue.jsonl`; serialize through `withQueueLock("x", ...)`.

async function channelDir(): Promise<string> {
  const dir = join(env.HOME, ".openclaw", "dashboard", "channels", "x");
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function queueFile(): Promise<string> {
  return join(await channelDir(), "queue.jsonl");
}

async function sentFile(): Promise<string> {
  return join(await channelDir(), "sent.jsonl");
}

async function loadList(file: string): Promise<XQueueItem[]> {
  return readJsonlFile<XQueueItem>(file);
}

async function appendItem(file: string, item: XQueueItem): Promise<void> {
  await appendJsonlLine(file, item);
}

async function rewriteList(file: string, items: XQueueItem[]): Promise<void> {
  return rewriteJsonlAtomic(file, items);
}

function audit(item: XQueueItem, outcome: GateOutcome): void {
  try {
    getAudit().record({
      id: `channel:x:gate:${item.id}:${outcome.outcome}`,
      sessionId: `channel-x-${item.kind}`,
      parentId: null,
      timestamp: new Date().toISOString(),
      actor: "agent",
      actionType: "decision",
      text: `[x ${item.kind} gate] ${outcome.outcome} (mode=${outcome.modeUsed}): ${item.body.slice(0, 200)}`,
      raw: { item, outcome },
    });
  } catch {
    /* swallow */
  }
}

/** Persist a draft and route it through the current mode gate; `approval` mode returns immediately and decides in the background. */
export async function enqueueAndRoute(input: {
  body: string;
  kind: "post" | "reply";
  replyToUrl?: string;
  vendor?: string;
  /**
   * Override the per-pipeline mode. Used by surfaces that own their own
   * approval gate (e.g. the VOICE drafts queue — Josh already tapped POST,
   * so we shouldn't re-prompt via Telegram). Pause + rules + caps still
   * apply; only the gate-mode decision is overridden.
   */
  forceMode?: GateMode;
}): Promise<GateOutcome> {
  const pipeline: Pipeline = input.kind === "reply" ? "replies" : "posts";
  const mode = await loadMode();

  // Resolve vendor at enqueue time and stamp it onto the item. Precedence:
  //   explicit input.vendor > X_SENDER env override > mode.activeSender.
  // Stamping at enqueue (vs read at send) prevents in-flight items from
  // jumping senders when `/x-sender` flips activeSender mid-queue.
  //
  // resolveVendor throws on unknown vendor strings;
  // turn that into a structured outcome so callers don't see a raw 500.
  let resolvedVendor: XSender;
  try {
    resolvedVendor = resolveVendor(input.vendor, mode.activeSender);
  } catch (err) {
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item: {
        id: randomUUID(),
        recipient: input.replyToUrl ?? "",
        body: input.body,
        vendor: "invalid",
        kind: input.kind,
        replyToUrl: input.replyToUrl,
        status: "error",
        createdAt: new Date().toISOString(),
        errorMessage: (err as Error).message,
      },
      modeUsed: mode[pipeline],
      message: (err as Error).message,
    };
    audit(outcome.item, outcome);
    return outcome;
  }

  // [C-25] Run rules validation at enqueue time, BEFORE the row hits
  // queue.jsonl, regardless of mode. Previously `doRunAutoPost` was the
  // only validate gate, so a draft_only or approval-mode enqueue with
  // an over-length / banned-phrase / missing-disclaimer body sat in the
  // queue showing `status=queued` until the operator manually flipped
  // mode or hit send. Edited reply text from `/api/x/replies` send
  // funnels through this path too — so a draft_only operator could
  // queue a 500-char reply that violated max_length without ever
  // seeing the validator's complaint. Fail closed and surface the
  // issues now.
  const rules = await loadRules();
  const enqueueValidation = validate(input.body, rules);
  if (!enqueueValidation.valid) {
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item: {
        id: randomUUID(),
        recipient: input.replyToUrl ?? "",
        body: input.body,
        vendor: resolvedVendor,
        kind: input.kind,
        replyToUrl: input.replyToUrl,
        status: "error",
        createdAt: new Date().toISOString(),
        errorMessage: `rules violation: ${enqueueValidation.issues.join("; ")}`,
      },
      modeUsed: mode[pipeline],
      message: `validator rejected: ${enqueueValidation.issues.join("; ")}`,
    };
    audit(outcome.item, outcome);
    return outcome;
  }

  // While paused, refuse to enqueue and return a synthetic "denied" item (not persisted to disk).
  if (await isPaused()) {
    const outcome: GateOutcome = {
      outcome: "paused",
      item: {
        id: randomUUID(),
        recipient: input.replyToUrl ?? "",
        body: input.body,
        vendor: resolvedVendor,
        kind: input.kind,
        replyToUrl: input.replyToUrl,
        status: "denied",
        createdAt: new Date().toISOString(),
        errorMessage: "paused — not enqueued",
      },
      modeUsed: mode[pipeline],
      message: "X outbound is paused; refusing to enqueue. Resume with /x-resume.",
    };
    audit(outcome.item, outcome);
    return outcome;
  }

  const item: XQueueItem = {
    id: randomUUID(),
    recipient: input.replyToUrl ?? "",
    body: input.body,
    vendor: resolvedVendor,
    kind: input.kind,
    replyToUrl: input.replyToUrl,
    status: "queued",
    createdAt: new Date().toISOString(),
  };
  await withQueueLock("x", async () => {
    await appendItem(await queueFile(), item);
  });

  const pipelineMode = input.forceMode ?? mode[pipeline];

  if (pipelineMode === "draft_only") {
    const outcome: GateOutcome = { outcome: "draft_kept", item, modeUsed: pipelineMode };
    audit(item, outcome);
    return outcome;
  }

  if (pipelineMode === "auto_post") {
    return runAutoPost(item, pipelineMode);
  }

  // approval mode: return IMMEDIATELY, run the approval flow in the background.
  return scheduleApproval(item, pipelineMode);
}

/**
 * Resolve the vendor a new draft should use. `process.env.X_SENDER` lets
 * operators force a sender for a single boot (debugging) without persisting
 * to mode.json.
 *
 * Validates against `VALID_VENDORS` and throws on unknown values rather
 * than silently falling back to Postiz.
 */
function resolveVendor(explicit: string | undefined, activeSender: XSender): XSender {
  const candidate = explicit ?? process.env.X_SENDER?.trim() ?? activeSender;
  if (!VALID_VENDORS.has(candidate as XSender)) {
    throw new Error(
      `invalid X sender vendor "${candidate}" — must be one of: ${[...VALID_VENDORS].join(", ")}`,
    );
  }
  return candidate as XSender;
}

interface VendorSendResult {
  ok: boolean;
  error?: string;
  /** Postiz post id (vendor=postiz) */
  postizPostId?: string;
  /** Browser-posted tweet URL (vendor=browser) */
  postedUrl?: string;
  /** Browser-posted tweet ID (vendor=browser) */
  postedTweetId?: string;
}

/** Dispatch to channel sender by item.vendor; normalizes Postiz/browser shapes into one VendorSendResult. */
async function sendForVendor(item: XQueueItem): Promise<VendorSendResult> {
  const replyToTweetId = item.replyToUrl ? tweetIdFromUrl(item.replyToUrl) ?? undefined : undefined;
  // Strict allowlist match. Legacy or manual vendor strings (e.g. rows
  // created before A1-2 routed all X sends through the gate, or rows with
  // `vendor: "manual"` from the generic queue POST path) must NOT be
  // dispatched to Postiz by default — that would silently turn a row
  // intended for manual paste-tracking into a real external post
  //. Fail closed instead.
  if (item.vendor === "browser") {
    const r = await sendXViaBrowser({ text: item.body, replyToTweetId });
    return {
      ok: r.ok,
      error: r.error,
      postedUrl: r.postedUrl,
      postedTweetId: r.postedTweetId,
    };
  }
  if (item.vendor === "postiz") {
    const r = await sendX({ text: item.body, replyToTweetId });
    return {
      ok: r.ok,
      error: r.error,
      postizPostId: r.postizPostId,
    };
  }
  return {
    ok: false,
    error:
      `unknown X vendor "${item.vendor}" — refusing to send. Re-create the queue item ` +
      `with vendor "browser" or "postiz", or delete the row. Legacy "manual" rows from ` +
      `before the A1-2 routing change are no longer auto-routed to Postiz.`,
  };
}

// Dead-letter timeout: races against the approval call so a hung approval-bridge surfaces as `error` not stuck `pending_approval`.
const APPROVAL_DEAD_LETTER_MS = 6 * 60 * 60 * 1000; // 6h

async function scheduleApproval(item: XQueueItem, mode: GateMode): Promise<GateOutcome> {
  // Mark item as pending_approval so /status shows the right state.
  await updateInQueue(item.id, (i) => ({ ...i, status: "pending_approval" as const }));

  // Background task — do NOT await. Errors are logged via audit.
  void (async () => {
    // Capture the dead-letter timer so we can clearTimeout() after Promise.race settles.
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const approvalP = requestApproval({
        agent: `x-${item.kind}`,
        prompt: `Send X ${item.kind}?\n\n${item.body}`,
        context: item.replyToUrl ? `Reply to: ${item.replyToUrl}` : undefined,
      });
      const timeoutP = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`approval timed out after ${APPROVAL_DEAD_LETTER_MS}ms`)),
          APPROVAL_DEAD_LETTER_MS,
        );
        // Belt-and-suspenders: even if a future code path drops the handle
        // before clearTimeout, .unref() prevents the timer from blocking
        // process exit.
        if (typeof (timeoutHandle as { unref?: () => void }).unref === "function") {
          (timeoutHandle as { unref?: () => void }).unref?.();
        }
      });
      const decision = await Promise.race([approvalP, timeoutP]);
      if (!decision.approved) {
        const updated = await updateInQueue(item.id, (i) => ({
          ...i,
          status: "denied" as const,
          errorMessage: decision.reason ?? decision.status ?? "denied",
        }));
        audit(updated ?? item, {
          outcome: "denied",
          item: updated ?? item,
          modeUsed: mode,
          message: decision.reason ?? decision.status,
        });
        return;
      }

      // Re-fetch the current queue item before sending. The user may have
      // deleted it between the approval prompt being sent and approved
      //. If the row is gone or no longer pending_approval, abort
      // without calling the vendor.
      const currentItems = await loadList(await queueFile());
      const live = currentItems.find((i) => i.id === item.id);
      if (!live) {
        audit(item, {
          outcome: "denied",
          item,
          modeUsed: mode,
          message: "item was deleted from queue before approval send",
        });
        return;
      }
      if (live.status !== "pending_approval") {
        audit(live, {
          outcome: "denied",
          item: live,
          modeUsed: mode,
          message: `item is no longer pending_approval (status=${live.status})`,
        });
        return;
      }

      // Approved → reset status to "queued" so runAutoPost's claim
      // (which only matches status==="queued") can take it. Without this,
      // every approved item failed the claim and stayed pending_approval
      // forever.
      const requeued = await updateInQueue(live.id, (i) => ({
        ...i,
        status: "queued" as const,
      }));
      const claimable = requeued ?? { ...live, status: "queued" as const };
      const sentOutcome = await runAutoPost(claimable, mode);
      // Re-tag for clarity in audit/log.
      audit(sentOutcome.item, {
        ...sentOutcome,
        outcome: sentOutcome.outcome === "auto_sent" ? "approved_sent" : sentOutcome.outcome,
      });
    } catch (err) {
      const updated = await updateInQueue(item.id, (i) => ({
        ...i,
        status: "error" as const,
        errorMessage: (err as Error).message,
      }));
      audit(updated ?? item, {
        outcome: "auto_failed",
        item: updated ?? item,
        modeUsed: mode,
        message: (err as Error).message,
      });
    } finally {
      // Always release the dead-letter timer once Promise.race settles —
      // otherwise the loser keeps a 6h setTimeout on the event loop.
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  })();

  const outcome: GateOutcome = {
    outcome: "pending_approval",
    item: { ...item, status: "pending_approval" },
    modeUsed: mode,
    message: "Approval requested via Telegram. Resolution will land in sent.jsonl or queue.",
  };
  audit(item, outcome);
  return outcome;
}

/**
 * Wrap runAutoPost in a process-wide mutex so cap enforcement is atomic
 * with the send. Two concurrent callers serialize through this lock; the
 * second one observes the first's `sent.jsonl` write before its own cap
 * check.
 *
 * The lock key is independent of the queue mutex, so inner queue
 * mutations (`updateInQueue`, `moveToSent`) don't deadlock.
 */
async function runAutoPost(item: XQueueItem, mode: GateMode): Promise<GateOutcome> {
  return withLock(RUN_AUTOPOST_LOCK, () => doRunAutoPost(item, mode));
}

async function doRunAutoPost(item: XQueueItem, mode: GateMode): Promise<GateOutcome> {
  // Reply-target validation: if this is supposed to be a reply but the URL
  // can't be parsed into a tweet ID, refuse the send rather than silently
  // posting it as a top-level tweet.
  if (item.kind === "reply") {
    if (!item.replyToUrl || !tweetIdFromUrl(item.replyToUrl)) {
      const updated = await updateInQueue(item.id, (i) => ({
        ...i,
        status: "error" as const,
        errorMessage: `reply URL missing or unparseable: ${item.replyToUrl ?? "(none)"}`,
      }));
      const outcome: GateOutcome = {
        outcome: "auto_failed",
        item: updated ?? item,
        modeUsed: mode,
        message: `reply URL missing or unparseable: ${item.replyToUrl ?? "(none)"}`,
      };
      audit(updated ?? item, outcome);
      return outcome;
    }
  }

  const rules = await loadRules();
  const v = validate(item.body, rules);
  if (!v.valid) {
    const updated = await updateInQueue(item.id, (i) => ({
      ...i,
      status: "error" as const,
      errorMessage: `rules violation: ${v.issues.join("; ")}`,
    }));
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item: updated ?? item,
      modeUsed: mode,
      message: `validator rejected: ${v.issues.join("; ")}`,
    };
    audit(updated ?? item, outcome);
    return outcome;
  }
  // Cap check BEFORE the atomic claim. If we're over the cap there's
  // nothing to claim — leaving the item in the queue lets the user retry
  // tomorrow once the cap window resets. RUN_AUTOPOST_LOCK serializes
  // this call so two concurrent senders can't both pass the same cap
  // check.
  const capIssue = await enforceDailyCaps(item, rules);
  if (capIssue) {
    // Cap blocks SHOULD be retryable next day. Keep the row queued (not
    // "error") so when the cap window rolls over the next claim attempt
    // can pick it up. Stash the cap message so the UI can still surface
    // why it didn't send. Previously this set status="error" and the
    // claim path (status==="queued") could never re-enter, so the item
    // was orphaned forever.
    const updated = await updateInQueue(item.id, (i) => ({
      ...i,
      status: "queued" as const,
      errorMessage: capIssue,
    }));
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item: updated ?? item,
      modeUsed: mode,
      message: capIssue,
    };
    audit(updated ?? item, outcome);
    return outcome;
  }

  // Atomic claim under the queue lock with sent-first journal pattern:
  // remove from queue.jsonl AND write a status="sending" row to
  // sent.jsonl. If the vendor send fails or the process crashes, the
  // sent.jsonl entry is the durable recovery signal. Successful sends
  // append a new status="sent" row; readers reconcile by id.
  //
  // We accept BOTH "queued" (auto_post path) and "pending_approval"
  // (approval path after a human approved) — otherwise approval-mode
  // items can never claim and always return auto_failed [C-1].
  // BUG_AUDIT #026: wrap the in-process queue lock with an outer cross-process
  // lock so two dashboard processes on the same machine cannot both claim the
  // same queue item.
  const xpRelease = await acquireCrossProcessLock(GATE_LOCK_PATH);
  let claim: XQueueItem | null;
  try {
    claim = await withQueueLock("x", async () => {
      const qFile = await queueFile();
      const items = await loadList(qFile);
      const idx = items.findIndex(
        (i) =>
          i.id === item.id &&
          (i.status === "queued" || i.status === "pending_approval"),
      );
      if (idx < 0) return null;
      const claimed: XQueueItem = {
        ...items[idx],
        status: "sending",
        sentAt: new Date().toISOString(),
      };
      items.splice(idx, 1);
      // Sent-first: durable journal before queue rewrite.
      await appendItem(await sentFile(), claimed);
      await rewriteList(qFile, items);
      return claimed;
    });
  } finally {
    await xpRelease();
  }
  if (!claim) {
    // Item disappeared between the caller fetching it and our atomic
    // claim — concurrent send or delete won the race.
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item,
      modeUsed: mode,
      message: "item no longer in queue at claim time (concurrent send or delete won the race)",
    };
    audit(item, outcome);
    return outcome;
  }

  // Wrap sendForVendor in a try/catch so a thrown vendor exception
  // (DNS/TLS/socket failures that fetch can throw before an HTTP response)
  // still records an error journal row and returns auto_failed instead of
  // crashing the request and leaving the row stuck in `sending` [C-3].
  let r: VendorSendResult;
  try {
    r = await sendForVendor(claim);
  } catch (err) {
    r = { ok: false, error: `vendor threw: ${(err as Error).message ?? String(err)}` };
  }
  if (!r.ok) {
    // Vendor failed after the atomic claim. Append an error record so the
    // earlier "sending" journal row reconciles to "error" by id.
    const errored: XQueueItem = {
      ...claim,
      status: "error",
      errorMessage: r.error,
      sentAt: new Date().toISOString(),
    };
    await withQueueLock("x", async () => {
      await appendItem(await sentFile(), errored);
    });
    const outcome: GateOutcome = {
      outcome: "auto_failed",
      item: errored,
      modeUsed: mode,
      message: r.error,
    };
    audit(errored, outcome);
    return outcome;
  }
  const sent: XQueueItem = {
    ...claim,
    postizPostId: r.postizPostId,
    postedUrl: r.postedUrl,
    postedTweetId: r.postedTweetId,
    status: "sent",
    sentAt: new Date().toISOString(),
  };
  // Append the success record. Earlier "sending" row remains for
  // forensic recovery; readers reconcile by id (latest wins).
  await withQueueLock("x", async () => {
    await appendItem(await sentFile(), sent);
  });
  const outcome: GateOutcome = {
    outcome: "auto_sent",
    item: sent,
    modeUsed: mode,
  };
  audit(sent, outcome);
  return outcome;
}

async function updateInQueue(
  id: string,
  patch: (i: XQueueItem) => XQueueItem,
): Promise<XQueueItem | null> {
  return withQueueLock("x", async () => {
    const file = await queueFile();
    const items = await loadList(file);
    const idx = items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const updated = patch(items[idx]);
    items[idx] = updated;
    await rewriteList(file, items);
    return updated;
  });
}

/** UTC midnight ISO; daily caps roll over at the same wall-clock instant for every operator regardless of TZ. */
export function startOfTodayUtcIso(): string {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  ).toISOString();
}

/** Extract the reply target's handle from a tweet URL; null+canonical:false for share-sheet shortlinks (`/i/web/...`). */
export function extractReplyTarget(url: string): { handle: string | null; canonical: boolean } {
  // Canonical reply target: /<handle>/status/<id>
  const canonicalMatch = url.match(/(?:twitter\.com|x\.com)\/([^/?#]+)\/status\/\d+/i);
  if (canonicalMatch) {
    const handle = canonicalMatch[1].toLowerCase();
    // /i/ is the share-sheet placeholder; even though it appears in canonical
    // shape with `/i/web/status/<id>` (handled below), we explicitly reject
    // it as an author handle so it doesn't leak into the bucket.
    if (handle === "i") return { handle: null, canonical: false };
    return { handle, canonical: true };
  }
  // Share-sheet shortlink: /i/web/status/<id> — author unknown without oembed.
  if (/(?:twitter\.com|x\.com)\/i\/web\/status\/\d+/i.test(url)) {
    return { handle: null, canonical: false };
  }
  return { handle: null, canonical: false };
}

async function enforceDailyCaps(item: XQueueItem, rules: Rules): Promise<string | null> {
  // True UTC midnight cutoff so caps roll over at the same instant for every
  // operator regardless of TZ. Filter sent.jsonl to ONLY rows that were
  // actually delivered to the vendor (status === "sent"). Failed/cap-blocked
  // rows live in the same file with status === "error"; counting those toward
  // caps would mean one transient sender failure burns the day's budget. The
  // sent-first journal pattern also writes status="sending" rows; those are
  // filtered out the same way.
  //
  // [C-22] sent.jsonl is journal-style and can hold multiple rows for the
  // same id — a "sending" row at claim time, then a "sent" row at success
  // (and an "error" row if a previous attempt failed). A retry of a
  // previously-errored item appends a fresh "sent" row alongside the
  // older "error" row. Without dedupe by id, an unlucky duplicate-send
  // (e.g. claim-race winner appended "sent" twice) would burn the
  // operator's daily budget twice for one logical post. Mirrors
  // `pacer/queue.readSent` which already dedupes the journal. Choose the
  // latest row per id so an "error → sent" retry counts as 1 sent (not 0
  // because the old row was error), and "sent → sent" duplicates collapse
  // to 1.
  const cutoff = startOfTodayUtcIso();
  const sentToday = collapseJournalById(await loadList(await sentFile())).filter(
    (i) => i.status === "sent" && (i.sentAt ?? i.createdAt) >= cutoff,
  );

  if (item.kind === "post") {
    const count = sentToday.filter((i) => i.kind === "post").length;
    if (count >= rules.max_posts_per_day) {
      return `daily post cap reached (${count}/${rules.max_posts_per_day})`;
    }
    return null;
  }

  if (item.kind !== "reply" || !item.replyToUrl) return null;
  // Bucket key: canonical author handle, or tweet ID for /i/status/<id>
  // URLs. Previously a generic regex collapsed every /i/status/<id> reply
  // under the fake handle "i".
  const target = bucketKey(item.replyToUrl);
  if (!target) return null;
  const count = sentToday.filter(
    (i) => i.kind === "reply" && i.replyToUrl && bucketKey(i.replyToUrl) === target,
  ).length;
  if (count >= rules.max_replies_per_target_per_day) {
    const label = target.startsWith("tweet:") ? target : `@${target}`;
    return `per-target reply cap reached for ${label} (${count}/${rules.max_replies_per_target_per_day})`;
  }
  return null;
}

function bucketKey(url: string): string | null {
  const handle = authorHandleFromUrl(url);
  if (handle) return handle;
  const tweetId = tweetIdFromUrl(url);
  return tweetId ? `tweet:${tweetId}` : null;
}

/**
 * Collapse the sent.jsonl journal so each id appears at most once,
 * preferring the latest terminal row (`sent` / `error`) over a
 * non-terminal `sending` row, and the latest `sentAt` between two
 * terminals [C-22]. Mirrors `pacer/queue.readSent` so cap accounting
 * matches what the queue UI already shows. Exported for tests.
 */
export function collapseJournalById(items: XQueueItem[]): XQueueItem[] {
  const isTerminal = (s: XQueueItem["status"]): boolean =>
    s === "sent" || s === "error";
  const byId = new Map<string, XQueueItem>();
  for (const it of items) {
    const prior = byId.get(it.id);
    if (!prior) {
      byId.set(it.id, it);
      continue;
    }
    if (isTerminal(it.status) && !isTerminal(prior.status)) {
      byId.set(it.id, it);
    } else if (
      isTerminal(it.status) &&
      isTerminal(prior.status) &&
      (it.sentAt ?? "") >= (prior.sentAt ?? "")
    ) {
      byId.set(it.id, it);
    }
  }
  const lastIndex = new Map<string, number>();
  items.forEach((it, idx) => lastIndex.set(it.id, idx));
  return Array.from(byId.values()).sort(
    (a, b) => (lastIndex.get(a.id) ?? 0) - (lastIndex.get(b.id) ?? 0),
  );
}

/**
 * [BUG_AUDIT #036] Startup reconciliation for stale `pending_approval`
 * and `sending` rows.
 *
 *   - `pending_approval`: a row was durably set but the in-process
 *     scheduleApproval closure died with the previous boot. Without
 *     reconciliation, the row stays pending forever and operators have
 *     no way to recover it. Strategy: any `pending_approval` row older
 *     than `staleAfterMs` (default 6h, matching the in-process dead-
 *     letter timer) is flipped to `error` with a clear message so
 *     operators see why and can re-trigger the gate.
 *
 *   - `sending` rows in queue.jsonl: same as #035 in the pacer. A
 *     crash between claim and terminal `sent`/`error` append leaves
 *     a journal `sending` row in sent.jsonl. Append a synthetic
 *     `error` row (do NOT auto-resend — vendor side may have
 *     completed). Operators decide whether to re-queue.
 *
 * Returns counts so the boot path can log how much it cleaned up.
 *
 * Design note: queue.jsonl `sending` is unusual for X gate — claim
 * removes from queue.jsonl and writes `sending` to sent.jsonl. So
 * the queue-side reconciliation just covers any rows that for some
 * reason were left as `sending` in queue.jsonl (legacy or partial
 * write). See #037 for the sent.jsonl side.
 */
export async function reconcileStaleXApproval(
  staleAfterMs: number = 6 * 60 * 60 * 1000,
): Promise<{
  pendingApprovalExpired: number;
  sendingRecovered: number;
}> {
  const now = Date.now();
  let pendingApprovalExpired = 0;
  let sendingRecovered = 0;

  // 1. Pending-approval rows in queue.jsonl: expire stale ones.
  await withQueueLock("x", async () => {
    const qFile = await queueFile();
    const items = await loadList(qFile);
    let mutated = false;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.status !== "pending_approval") continue;
      const ageMs = now - Date.parse(it.createdAt);
      if (!Number.isFinite(ageMs)) continue;
      if (ageMs <= staleAfterMs) continue;
      items[i] = {
        ...it,
        status: "error",
        errorMessage:
          "stale pending_approval (process restarted before approval closure resolved); retry via /x-replies or /api/channels/x/queue",
      };
      mutated = true;
      pendingApprovalExpired += 1;
    }
    if (mutated) {
      await rewriteList(qFile, items);
    }
  });

  // 2. sent.jsonl `sending` rows with no terminal counterpart: append
  //    synthetic recovery error so accounting + UI stop showing them
  //    as in-flight. We rely on the existing collapse-by-id logic in
  //    callers (collapseJournalById) so it's enough to append a fresh
  //    terminal row.
  const sentItems = collapseJournalById(await loadList(await sentFile()));
  for (const it of sentItems) {
    if (it.status !== "sending") continue;
    const recovery: XQueueItem = {
      ...it,
      status: "error",
      sentAt: new Date().toISOString(),
      errorMessage:
        "crash-recovery: process exited mid-send. Vendor delivery is uncertain; check the post URL before re-queuing.",
    };
    try {
      await withQueueLock("x", async () => {
        await appendItem(await sentFile(), recovery);
      });
      sendingRecovered += 1;
    } catch (err) {
      console.warn(
        "[x/gate] reconcileStaleXApproval: failed to append recovery row for",
        it.id,
        (err as Error).message,
      );
    }
  }

  return { pendingApprovalExpired, sendingRecovered };
}

/** Send an existing queue item through the gate so pause/mode/rules/caps are respected. */
export async function gatedSendExistingItem(
  itemId: string,
): Promise<GateOutcome | null> {
  const items = await loadList(await queueFile());
  const item = items.find((i) => i.id === itemId);
  if (!item) return null;
  if (await isPaused()) {
    return {
      outcome: "paused",
      item,
      modeUsed: (await loadMode())[item.kind === "reply" ? "replies" : "posts"],
      message: "X outbound is paused; refusing to send",
    };
  }
  const pipeline: Pipeline = item.kind === "reply" ? "replies" : "posts";
  const mode = (await loadMode())[pipeline];
  if (mode === "draft_only") {
    return {
      outcome: "draft_kept",
      item,
      modeUsed: mode,
      message: "Pipeline is draft_only; refusing to send. Flip mode to approval or auto_post first.",
    };
  }
  // For both `approval` and `auto_post` modes, manually-triggered send goes
  // through the same validate+caps+sendX path.
  return runAutoPost(item, mode);
}
