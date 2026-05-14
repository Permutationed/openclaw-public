import { mkdirSync, readFileSync, existsSync, promises as fsp } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { withFileLock, atomicWrite, withOsFileLock } from "@/lib/file-lock";
import type { ChannelKey } from "@/lib/pacer/settings";

/**
 * Broader channel set the JSONL queue supports — pacer-managed channels plus
 * legacy telegram. The pacer worker only runs for `ChannelKey`; telegram
 * uses the same files but is driven by the manual queue route only.
 */
export type QueueChannel = ChannelKey | "telegram";

export interface QueueItem {
  id: string;
  recipient: string;
  subject?: string;
  body: string;
  vendor: string;
  scheduledFor?: string;
  status: "queued" | "sent" | "error" | "sending";
  createdAt: string;
  sentAt?: string;
  errorMessage?: string;
  /** Source provenance — useful for de-duping (e.g. lead id that produced this). */
  sourceRef?: string;
}

export function channelDir(channel: QueueChannel): string {
  const home = process.env.HOME || homedir();
  const dir = join(home, ".openclaw", "dashboard", "channels", channel);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function queueFilePath(channel: QueueChannel): string {
  return join(channelDir(channel), "queue.jsonl");
}

export function sentFilePath(channel: QueueChannel): string {
  return join(channelDir(channel), "sent.jsonl");
}

function loadList(file: string): QueueItem[] {
  if (!existsSync(file)) return [];
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  // Per-line parse so a single malformed/truncated row doesn't drop the
  // whole queue. A truncated final append from a crash previously made
  // the worker think the queue was empty and could even cause a
  // destructive empty-rewrite. Skip bad lines, log a warning so operators
  // see the corruption.
  const out: QueueItem[] = [];
  let badLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as QueueItem);
    } catch {
      badLines += 1;
    }
  }
  if (badLines > 0) {
    console.warn(`[pacer/queue] ${file}: skipped ${badLines} malformed line(s)`);
  }
  return out;
}

export function readQueue(channel: QueueChannel): QueueItem[] {
  return loadList(queueFilePath(channel));
}

export function readSent(channel: QueueChannel): QueueItem[] {
  // [D-24] sent.jsonl is journal-style: a "sending" row is appended when
  // the worker claims an item, then a terminal row ("sent" / "error") is
  // appended after dispatch settles. Without dedupe, downstream UIs
  // double-count every send. Collapse by id, preferring the most-recent
  // terminal status; "sending" is only kept if no terminal row exists yet
  // (i.e. the send is genuinely in-flight or the dashboard crashed mid-send).
  const all = loadList(sentFilePath(channel));
  const byId = new Map<string, QueueItem>();
  const isTerminal = (s: QueueItem["status"]): boolean =>
    s === "sent" || s === "error";
  for (const item of all) {
    const prior = byId.get(item.id);
    if (!prior) {
      byId.set(item.id, item);
      continue;
    }
    // Prefer terminal over sending; among terminals prefer the later sentAt.
    if (isTerminal(item.status) && !isTerminal(prior.status)) {
      byId.set(item.id, item);
    } else if (
      isTerminal(item.status) &&
      isTerminal(prior.status) &&
      (item.sentAt ?? "") >= (prior.sentAt ?? "")
    ) {
      byId.set(item.id, item);
    }
  }
  // Preserve insertion order from the last occurrence of each id.
  const lastIndex = new Map<string, number>();
  all.forEach((item, idx) => lastIndex.set(item.id, idx));
  return Array.from(byId.values()).sort(
    (a, b) => (lastIndex.get(a.id) ?? 0) - (lastIndex.get(b.id) ?? 0),
  );
}

/**
 * Per-channel async mutex around queue.jsonl. Every mutation path
 * (worker tick, manual PATCH, source append) must acquire this so
 * concurrent writers don't lose items via interleaved read-modify-write
 * or clobber an in-flight `appendQueue` with a full rewrite.
 *
 * Keyed on the queue file path so the existing `withFileLock` mutex map
 * serializes all writers across modules.
 */
export function withQueueLock<T>(channel: QueueChannel, fn: () => Promise<T>): Promise<T> {
  return withFileLock(queueFilePath(channel), fn);
}

function serializeJsonl(items: QueueItem[]): string {
  if (!items.length) return "";
  return items.map((i) => JSON.stringify(i)).join("\n") + "\n";
}

/** Lock-protected append. Use inside withQueueLock if combining with other ops. */
export async function appendQueue(channel: QueueChannel, item: QueueItem): Promise<void> {
  await withQueueLock(channel, async () => {
    await fsp.appendFile(queueFilePath(channel), JSON.stringify(item) + "\n", "utf8");
  });
}

/**
 * Append a journal row to sent.jsonl.
 *
 * [D-B1 D-36] Acquires both an in-process per-file mutex AND an OS file lock
 * before appending. POSIX `appendFile` only guarantees atomic writes up to
 * PIPE_BUF (~4KB); for larger rows two concurrent writers can interleave
 * bytes, producing a malformed line that `loadList` silently drops as
 * "skipped malformed line". For an append-only audit journal that loss is
 * unrecoverable. A CLI sender + the dashboard worker both legitimately
 * write to the same channel's sent.jsonl, so cross-process protection is
 * required even though intra-process serialization would handle the
 * single-process case.
 */
export async function appendSent(channel: QueueChannel, item: QueueItem): Promise<void> {
  const path = sentFilePath(channel);
  await withFileLock(path, () =>
    withOsFileLock(path, async () => {
      await fsp.appendFile(path, JSON.stringify(item) + "\n", "utf8");
    }, { timeoutMs: 10_000 }),
  );
}

/**
 * Atomic full-file rewrite of queue.jsonl. Caller MUST hold withQueueLock
 * (or be inside withQueueLock); this avoids reacquiring the same per-file
 * mutex which would deadlock with `withFileLock`.
 */
export async function rewriteQueueLocked(channel: QueueChannel, items: QueueItem[]): Promise<void> {
  await atomicWrite(queueFilePath(channel), serializeJsonl(items));
}

/** Convenience: take the lock and rewrite. */
export async function rewriteQueue(channel: QueueChannel, items: QueueItem[]): Promise<void> {
  await withQueueLock(channel, () => rewriteQueueLocked(channel, items));
}

export interface EnqueueInput {
  recipient: string;
  body: string;
  subject?: string;
  vendor?: string;
  sourceRef?: string;
}

/**
 * Append a new queue item if no existing queued/sent item already references
 * the same sourceRef (idempotent for cron-driven source adapters).
 * Returns the inserted item, or null if skipped as duplicate.
 *
 * Two layers of locking:
 *   - In-process `withQueueLock` serializes module-local appends/rewrites
 *     so a concurrent worker pop can't race with our read-and-append.
 *   - OS-level `withOsFileLock` (an O_EXCL lockfile next to queue.jsonl)
 *     extends that protection across processes — a CLI sender + the
 *     dashboard worker would otherwise both pass the dedupe and
 *     double-queue the same `sourceRef`.
 *
 * Cost note: each call reads the entire queue.jsonl + sent.jsonl to dedupe,
 * so this is O(N+M) per call. Loops over many items should use
 * `enqueueManyIfNew` which builds the dedupe set ONCE and walks the batch.
 */
export async function enqueueIfNew(
  channel: QueueChannel,
  input: EnqueueInput,
): Promise<QueueItem | null> {
  const path = queueFilePath(channel);
  // [D-23] withOsFileLock throws on timeout. Without re-tagging, callers
  // (CSV importers, tests) treated the rejection the same as a sourceRef
  // dedupe-skip and counted it as `null`, under-reporting partial failures.
  // Surface lock-timeout as a typed error so the caller can distinguish
  // and retry / report "import incomplete." Other errors still propagate.
  try {
    return await withQueueLock(channel, () =>
      withOsFileLock(path, async () => {
        if (input.sourceRef) {
          const existing = [...readQueue(channel), ...readSent(channel)].find(
            (i) => i.sourceRef === input.sourceRef,
          );
          if (existing) return null;
        }
        const item: QueueItem = {
          id: randomUUID(),
          recipient: input.recipient,
          subject: input.subject,
          body: input.body,
          vendor: input.vendor ?? defaultVendor(channel),
          status: "queued",
          createdAt: new Date().toISOString(),
          sourceRef: input.sourceRef,
        };
        await fsp.appendFile(path, JSON.stringify(item) + "\n", "utf8");
        return item;
      }, { timeoutMs: 10_000 }),
    );
  } catch (err) {
    const e = err as Error;
    if (e.message?.includes("withOsFileLock: timed out")) {
      const wrapped = new Error(
        `enqueueIfNew: lock contention on ${path} (10s timeout). Retry; another writer is holding the queue file lock.`,
      );
      (wrapped as Error & { code?: string }).code = "QUEUE_LOCK_TIMEOUT";
      throw wrapped;
    }
    throw err;
  }
}

/**
 * Batched variant of enqueueIfNew. Reads queue + sent JSONL ONCE, builds the
 * dedupe Set up front, then appends every non-duplicate item under a single
 * lock. For pacer source adapters that may consider hundreds of items per
 * tick this is O(N+M+K) instead of O(K*(N+M)) for K candidates and N+M
 * existing rows.
 *
 * Returns parallel arrays so the caller can attribute inserts vs. skips
 * to specific input indices.
 */
export async function enqueueManyIfNew(
  channel: QueueChannel,
  inputs: EnqueueInput[],
): Promise<Array<QueueItem | null>> {
  if (inputs.length === 0) return [];
  const path = queueFilePath(channel);
  return await withQueueLock(channel, () =>
    withOsFileLock(path, async () => {
      const seen = new Set<string>();
      for (const item of readQueue(channel)) {
        if (item.sourceRef) seen.add(item.sourceRef);
      }
      for (const item of readSent(channel)) {
        if (item.sourceRef) seen.add(item.sourceRef);
      }
      const results: Array<QueueItem | null> = new Array(inputs.length).fill(null);
      let buffer = "";
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i];
        if (input.sourceRef) {
          if (seen.has(input.sourceRef)) {
            results[i] = null;
            continue;
          }
          seen.add(input.sourceRef);
        }
        const item: QueueItem = {
          id: randomUUID(),
          recipient: input.recipient,
          subject: input.subject,
          body: input.body,
          vendor: input.vendor ?? defaultVendor(channel),
          status: "queued",
          createdAt: new Date().toISOString(),
          sourceRef: input.sourceRef,
        };
        results[i] = item;
        buffer += JSON.stringify(item) + "\n";
      }
      if (buffer) {
        await fsp.appendFile(path, buffer, "utf8");
      }
      return results;
    }, { timeoutMs: 10_000 }),
  );
}

function defaultVendor(channel: QueueChannel): string {
  if (channel === "email") return "outlook-applescript";
  if (channel === "x") return "postiz";
  if (channel === "linkedin") return "playwright";
  if (channel === "telegram") return "telegram";
  return "manual";
}
