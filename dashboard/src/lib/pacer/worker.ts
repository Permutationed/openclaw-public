import { sendViaOutlook } from "@/lib/channels/email";
import { runLinkedInConnectPw } from "@/lib/linkedin-bot/connect-pw";
import { computeBurstDelayMs, msUntilQuietHoursEnd } from "@/lib/pacer/burst";
import {
  appendSent,
  queueFilePath,
  readQueue,
  readSent,
  rewriteQueueLocked,
  withQueueLock,
  type QueueItem,
} from "@/lib/pacer/queue";
import { withOsFileLock } from "@/lib/file-lock";
import { readPacer, type ChannelKey } from "@/lib/pacer/settings";
import { enqueueFromLeads, leadIdFromSourceRef, markLeadSent } from "@/lib/pacer/sources/leads";
import { generateFromPrompt } from "@/lib/pacer/sources/ai-prompt";

export interface WorkerStatus {
  running: boolean;
  startedAt?: string;
  lastTickAt?: string;
  lastSendAt?: string;
  nextSendInMs?: number;
  totalSent: number;
  totalErrors: number;
  reason?: string;
}

interface WorkerState {
  status: WorkerStatus;
  abort: AbortController | null;
  loop: Promise<void> | null;
  scheduledNextSendAt?: number;
}

const STATE: Map<ChannelKey, WorkerState> = new Map();

function ensureState(channel: ChannelKey): WorkerState {
  let s = STATE.get(channel);
  if (!s) {
    s = {
      status: { running: false, totalSent: 0, totalErrors: 0 },
      abort: null,
      loop: null,
    };
    STATE.set(channel, s);
  }
  return s;
}

export function getWorkerStatus(channel: ChannelKey): WorkerStatus {
  const s = ensureState(channel);
  const status = { ...s.status };
  if (s.scheduledNextSendAt) {
    status.nextSendInMs = Math.max(0, s.scheduledNextSendAt - Date.now());
  }
  return status;
}

/**
 * Channels for which the worker is intentionally disabled.
 *
 * X has no real DM/reply sender wired through the dashboard yet — `sendX`
 * publishes a public tweet via Postiz and ignores the recipient field.
 * Auto-sending recipient-scoped X items would silently turn intended DMs
 * into public broadcasts, bypassing the X gate's pause/approval modes.
 * Manual sends still work through the gated /api/channels/x/queue PATCH
 * path; only the auto-pacer is disabled.
 */
const DISABLED_CHANNELS: ReadonlySet<ChannelKey> = new Set(["x"]);

/**
 * [BUG_AUDIT #035] Reconcile orphaned `sending` rows in sent.jsonl that
 * have no matching terminal row. These come from a crash AFTER the
 * `sending` claim journal write but BEFORE the terminal `sent`/`error`
 * append. Without reconciliation, the queue accounting (and the UI
 * status) would treat these as in-flight forever and the queue item is
 * already gone (we removed it during claim).
 *
 * Strategy: append a synthetic `error` row marking the in-flight row as
 * crash-recovered. We do NOT auto-re-queue — re-sending could double-
 * deliver a message that may have actually completed at the vendor side
 * before crash. Operators see the error row and decide.
 */
export async function reconcileStaleSending(channel: ChannelKey): Promise<number> {
  const all = readSent(channel);
  // readSent collapses by id; rows still in `sending` after collapse are
  // genuinely orphaned (no terminal counterpart).
  const orphans = all.filter((r) => r.status === "sending");
  if (orphans.length === 0) return 0;
  for (const orphan of orphans) {
    const recovery: QueueItem = {
      ...orphan,
      status: "error",
      sentAt: new Date().toISOString(),
      errorMessage:
        "crash-recovery: process exited mid-send. Review whether the vendor delivered before re-queuing.",
    };
    try {
      await appendSent(channel, recovery);
    } catch (err) {
      console.warn(
        `[pacer/worker] reconcileStaleSending: failed to append recovery row for ${orphan.id}:`,
        (err as Error).message,
      );
    }
  }
  return orphans.length;
}

export function startWorker(channel: ChannelKey): WorkerStatus {
  const s = ensureState(channel);
  if (DISABLED_CHANNELS.has(channel)) {
    s.status = {
      running: false,
      totalSent: s.status.totalSent,
      totalErrors: s.status.totalErrors,
      reason:
        "auto-send disabled for X — no DM/reply path wired; use the X gate manually",
    };
    return getWorkerStatus(channel);
  }
  if (s.status.running) return getWorkerStatus(channel);
  // [BUG_AUDIT #035] Best-effort: run reconciliation BEFORE we start the
  // loop so any orphaned `sending` rows from a previous crash are
  // marked as recoverable errors and don't show up as in-flight forever.
  // Failure is non-fatal — the loop still starts.
  void reconcileStaleSending(channel).catch((err) => {
    console.warn(
      `[pacer/worker] reconcileStaleSending(${channel}) failed:`,
      (err as Error).message,
    );
  });
  const ac = new AbortController();
  s.abort = ac;
  s.status = {
    running: true,
    startedAt: new Date().toISOString(),
    totalSent: s.status.totalSent,
    totalErrors: s.status.totalErrors,
  };
  s.loop = runLoop(channel, ac.signal).catch((err) => {
    // Flip running off + clear scheduling so the UI status is truthful. No auto-restart on crash.
    s.status = {
      ...s.status,
      running: false,
      reason: `loop crashed: ${(err as Error).message}`,
    };
    s.abort = null;
    s.loop = null;
    s.scheduledNextSendAt = undefined;
  });
  return getWorkerStatus(channel);
}

export function stopWorker(channel: ChannelKey): WorkerStatus {
  const s = ensureState(channel);
  if (s.abort) s.abort.abort();
  // [BUG_AUDIT #034] Status flips immediately so callers see "not
  // running", but the underlying loop may still be inside a vendor
  // call. The signal we just aborted will surface as `aborted before
  // dispatch` on the next iteration; the in-flight call (if any) gets
  // the signal via the dispatch threading so vendors that honor
  // AbortSignal (Outlook fetch, LinkedIn Playwright) can settle.
  s.abort = null;
  s.loop = null;
  s.status.running = false;
  s.scheduledNextSendAt = undefined;
  return getWorkerStatus(channel);
}

/**
 * [BUG_AUDIT #034] Test/admin variant: stop and await the loop's
 * actual settlement. Used by integration tests and graceful-shutdown
 * paths so callers can prove the loop has fully drained before
 * declaring "stopped".
 */
export async function stopWorkerAndAwait(channel: ChannelKey): Promise<WorkerStatus> {
  const s = ensureState(channel);
  const loop = s.loop;
  stopWorker(channel);
  if (loop) {
    try {
      await loop;
    } catch {
      /* loop crashes are surfaced via status.reason in startWorker's catch */
    }
  }
  return getWorkerStatus(channel);
}

async function runLoop(channel: ChannelKey, signal: AbortSignal): Promise<void> {
  const s = ensureState(channel);
  while (!signal.aborted) {
    s.status.lastTickAt = new Date().toISOString();
    const cfg = readPacer(channel);
    if (!cfg.enabled) {
      s.status.reason = "pacer disabled";
      stopWorker(channel);
      return;
    }
    if (cfg.quietHoursLocal) {
      const wait = msUntilQuietHoursEnd(cfg.quietHoursLocal);
      if (wait > 0) {
        s.status.reason = `quiet hours; waking in ${Math.round(wait / 60_000)}m`;
        s.scheduledNextSendAt = Date.now() + wait;
        await sleep(wait, signal);
        continue;
      }
    }

    if (cfg.source.kind === "leads") {
      try {
        await enqueueFromLeads(channel);
      } catch (err) {
        s.status.reason = `leads source error: ${(err as Error).message}`;
      }
    }

    let queue = readQueue(channel);
    let next = queue.find((q) => q.status === "queued");
    if (!next && cfg.source.kind === "ai-prompt") {
      try {
        await generateFromPrompt(channel);
        queue = readQueue(channel);
        next = queue.find((q) => q.status === "queued");
      } catch (err) {
        s.status.reason = `ai-prompt source error: ${(err as Error).message}`;
      }
    }
    if (!next) {
      s.status.reason = "queue empty; idling 60s";
      s.scheduledNextSendAt = Date.now() + 60_000;
      await sleep(60_000, signal);
      continue;
    }

    const delayMs = computeBurstDelayMs(cfg.burstTotal, cfg.burstWindowMinutes);
    s.scheduledNextSendAt = Date.now() + delayMs;
    s.status.reason = `next send in ${Math.round(delayMs / 1000)}s`;
    await sleep(delayMs, signal);
    if (signal.aborted) return;

    // [D-B1 D-42] Re-check quiet hours after the inter-arrival sleep. The
    // pre-sleep gate at the top of the loop only catches "already in quiet
    // hours when the iteration started". For a sleep that crosses the quiet
    // boundary (e.g. 21:55 + 30min delay → 22:25 inside a 22-7 window) we
    // would otherwise dispatch DURING quiet hours, breaking the pacer
    // contract. Re-read settings (operator may have toggled) and bounce back
    // to the loop top so the standard quiet-hours wait fires before claim.
    if (signal.aborted) return;
    const recheckCfg = readPacer(channel);
    if (recheckCfg.quietHoursLocal) {
      const wait = msUntilQuietHoursEnd(recheckCfg.quietHoursLocal);
      if (wait > 0) {
        s.status.reason = `quiet hours hit during inter-arrival sleep; waking in ${Math.round(wait / 60_000)}m`;
        s.scheduledNextSendAt = Date.now() + wait;
        await sleep(wait, signal);
        continue;
      }
    }

    // Atomically claim the item under the per-channel queue lock.
    // previously we removed from queue.jsonl, then dispatched,
    // then wrote to sent.jsonl. A crash in the dispatch window left the
    // item in NO durable file — outreach silently lost with no audit
    // trail. Now we write a journal entry to sent.jsonl with
    // status="sending" BEFORE removing from queue, so a recovery sweep
    // can detect orphaned in-flight items at startup.
    // D#8: nest the in-process per-channel mutex INSIDE a cross-process
    // OS file lock on the queue file. The previous version used only
    // `withQueueLock` (process-local), so a CLI tool or second
    // dashboard process could append to `queue.jsonl` while the worker
    // was rebuilding it from a stale snapshot — those rows were silently
    // clobbered. The OS lock has a bounded `timeoutMs: 10_000` so a
    // wedged peer can't hang the worker forever.
    const queuePath = queueFilePath(channel);
    const claimed = await withQueueLock(channel, () =>
      withOsFileLock(queuePath, async () => {
        const current = readQueue(channel);
        const i = current.findIndex((q) => q.id === next!.id && q.status === "queued");
        if (i < 0) return null;
        const popped = current[i];
        // Write the in-flight journal entry first.
        const inflight: QueueItem = {
          ...popped,
          status: "sending" as QueueItem["status"],
          sentAt: new Date().toISOString(),
        };
        await appendSent(channel, inflight);
        // Then remove from queue.
        current.splice(i, 1);
        await rewriteQueueLocked(channel, current);
        return popped;
      }, { timeoutMs: 10_000 }),
    );
    if (!claimed) continue;

    try {
      // [BUG_AUDIT #034] Pass the AbortSignal into dispatch so an
      // operator stop reaches in-flight Outlook/LinkedIn calls. Without
      // this, stopWorker flips status but the active vendor send
      // continues to completion — sending an email after the operator
      // explicitly stopped the worker.
      const result = await dispatch(channel, claimed, signal);
      const sentItem: QueueItem = {
        ...claimed,
        status: result.ok ? "sent" : "error",
        sentAt: new Date().toISOString(),
        errorMessage: result.ok ? undefined : result.error,
      };
      await appendSent(channel, sentItem);
      if (result.ok) {
        s.status.totalSent += 1;
        s.status.lastSendAt = sentItem.sentAt;
        s.status.reason = `sent → ${claimed.recipient}`;
        // Mirror manual /api/leads/act state transition for lead-sourced
        // sends so the lead row flips to "sent" instead of staying pending.
        if (channel === "email") {
          const leadId = leadIdFromSourceRef(claimed.sourceRef);
          if (leadId) {
            try {
              // [D-26] markLeadSent is now async (uses fsp.* instead of
              // sync writeFileSync/renameSync that blocked the event loop).
              await markLeadSent({
                leadId,
                sentMessageId: result.messageId,
                body: claimed.body,
              });
            } catch (err) {
              s.status.reason = `sent ${claimed.recipient}; lead update failed: ${(err as Error).message}`;
            }
          }
        }
      } else {
        s.status.totalErrors += 1;
        s.status.reason = `send failed: ${result.error}`;
      }
    } catch (err) {
      const errMsg = (err as Error).message;
      const sentItem: QueueItem = {
        ...claimed,
        status: "error",
        sentAt: new Date().toISOString(),
        errorMessage: errMsg,
      };
      await appendSent(channel, sentItem);
      s.status.totalErrors += 1;
      s.status.reason = `dispatch threw: ${errMsg}`;
    }
  }
}

interface DispatchResult {
  ok: boolean;
  error?: string;
  messageId?: string;
}

async function dispatch(
  channel: ChannelKey,
  item: QueueItem,
  signal?: AbortSignal,
): Promise<DispatchResult> {
  // [BUG_AUDIT #034] Honor a pre-aborted signal as a fast-fail before
  // calling any vendor. This catches the case where the user stopped
  // the worker between the inter-arrival sleep and the dispatch call.
  if (signal?.aborted) {
    return { ok: false, error: "aborted before dispatch" };
  }
  if (channel === "email") {
    // [BUG_AUDIT #020] Thread the AbortSignal into sendViaOutlook so an
    // in-flight osascript subprocess is killed when the operator stops the
    // worker mid-send, rather than completing delivery silently.
    const r = await sendViaOutlook(
      {
        to: [item.recipient],
        subject: item.subject ?? "",
        body: item.body,
      },
      signal,
    );
    return r.ok
      ? { ok: true, messageId: r.messageId }
      : { ok: false, error: r.error };
  }
  if (channel === "x") {
    // Defensive: startWorker refuses x; this should be unreachable. If the
    // worker is somehow run for x we hard-fail rather than broadcast a tweet.
    return {
      ok: false,
      error: "x auto-send disabled — would broadcast tweet, ignoring recipient",
    };
  }
  if (channel === "linkedin") {
    // [BUG_AUDIT #034] LinkedIn connect already accepts an AbortSignal —
    // pass it through so an in-flight Playwright session aborts cleanly
    // when the user stops the worker.
    const r = await runLinkedInConnectPw({
      profileUrl: item.recipient,
      note: item.body,
      signal,
    });
    return r.ok ? { ok: true } : { ok: false, error: r.error ?? r.note };
  }
  return { ok: false, error: `unknown channel ${channel}` };
}

/**
 * [BUG_AUDIT #020] Testable dispatch loop abstraction.
 *
 * Iterates over `items`, calling `sendFn(item, { signal })` for each one.
 * Before each iteration the signal is checked; if aborted the loop returns
 * early without calling sendFn. The signal is also forwarded into each
 * sendFn call so vendors can abort in-flight I/O (e.g. osascript, Playwright).
 *
 * Exported for unit tests. Production paths use `runLoop` / `dispatch` which
 * call `sendViaOutlook` directly; this function lets tests inject a synthetic
 * sendFn without patching the module registry.
 */
export async function runDispatchLoop<T>(opts: {
  items: T[];
  sendFn: (item: T, opts?: { signal?: AbortSignal }) => Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  const { items, sendFn } = opts;
  // Always provide a signal so sendFn recipients can reliably test
  // `Boolean(opts?.signal)` without special-casing the no-signal path.
  const signal = opts.signal ?? new AbortController().signal;
  for (const item of items) {
    // Check abort BEFORE each send so a mid-loop abort stops further sends.
    if (signal.aborted) return;
    await sendFn(item, { signal });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    function cleanup(): void {
      signal.removeEventListener("abort", onAbort);
    }
  });
}
