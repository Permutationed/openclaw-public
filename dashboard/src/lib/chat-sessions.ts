import { promises as fsp, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessage } from "@/lib/types";
import { withFileLock, atomicWrite, withOsFileLock } from "@/lib/file-lock";

const SESSIONS_DIR = join(homedir(), ".openclaw", "chat-sessions");
// One JSONL line per message. Hard cap so a runaway session can't fill disk.
const SESSION_MAX_LINES = 2000;

function ensureDir(): void {
  if (!existsSync(SESSIONS_DIR)) {
    mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

// Reject session ids that are too short to be plausible UUID-derived ids;
// short ids are enumerable (only 26^N combos) and conflate distinct callers.
function safeId(id: string): string {
  // Allow alnum + dash/underscore, length 8-64. Previously this allowed
  // length 1, which permitted enumeration attacks (try every 1-char id to
  // see if a session file exists; fuzz DELETE on every short id).
  return /^[A-Za-z0-9_\-]{8,64}$/.test(id) ? id : "";
}

function pathFor(id: string): string {
  ensureDir();
  return join(SESSIONS_DIR, `${id}.jsonl`);
}

export function newSessionId(): string {
  return randomUUID();
}

export interface PersistedMessage extends ChatMessage {
  ts: string;
}

export async function appendMessage(
  rawId: string | undefined,
  msg: ChatMessage,
): Promise<{ sessionId: string; appended: boolean }> {
  const id = rawId && safeId(rawId) ? rawId : newSessionId();
  const file = pathFor(id);
  const line: PersistedMessage = { ...msg, ts: msg.timestamp ?? new Date().toISOString() };
  const serialized = JSON.stringify(line) + "\n";
  // Concurrent-append race: append + rotate were independent; concurrent
  // calls (browser tabs, dashboard + CLI both writing to the same session)
  // could each pass the rotation gate and the slower `writeFile` would
  // clobber the other's appends.
  //
  // We now layer two locks:
  //   1) `withFileLock` — in-process serialization for tabs hitting the
  //      same Next.js worker.
  //   2) `withOsFileLock` — cross-process O_EXCL lockfile so a separate
  //      writer (CLI, second dashboard install) can't interleave.
  // We additionally rotate from in-memory state when possible (we know
  // exactly the line we just wrote), avoiding the partial-flush window
  // between appendFile and the readback that previously could drop the
  // most-recent append during rotation.
  return await withFileLock(file, async () =>
    withOsFileLock(file, async () => {
      try {
        // Open + write + fsync + close so a power loss between write and
        // close doesn't leave a half-written line in the JSONL.
        const fh = await fsp.open(file, "a");
        try {
          await fh.writeFile(serialized, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        try {
          const stat = await fsp.stat(file);
          // Bytes-first cap: 100 huge messages used to skate past the
          // (size > 4MB AND lines > 2000) gate because line count stayed low.
          // Trim oldest lines until back under the byte cap, regardless of
          // line count.
          if (stat.size > 4 * 1024 * 1024) {
            const raw = await fsp.readFile(file, "utf8");
            const lines = raw.trim().split("\n").filter(Boolean);
            // Hard cap on line count too (keeps line-heavy sessions bounded).
            const capped = lines.slice(-SESSION_MAX_LINES);
            // Walk newest-to-oldest, drop oldest until under byte cap.
            let bytes = capped.reduce(
              (acc, l) => acc + Buffer.byteLength(l, "utf8") + 1,
              0,
            );
            let drop = 0;
            while (bytes > 4 * 1024 * 1024 && drop < capped.length - 1) {
              bytes -= Buffer.byteLength(capped[drop], "utf8") + 1;
              drop += 1;
            }
            const next = capped.slice(drop);
            // atomicWrite already fsyncs+renames; safe under the same lock.
            await atomicWrite(file, next.join("\n") + "\n");
          }
        } catch {
          /* non-fatal */
        }
        return { sessionId: id, appended: true };
      } catch {
        return { sessionId: id, appended: false };
      }
    }),
  );
}

export async function readMessages(
  rawId: string,
  limit: number = 200,
): Promise<PersistedMessage[]> {
  const id = safeId(rawId);
  if (!id) return [];
  const file = pathFor(id);
  if (!existsSync(file)) return [];
  try {
    const raw = await fsp.readFile(file, "utf8");
    const lines = raw.trim().split("\n").filter(Boolean);
    const tail = lines.slice(-limit);
    const out: PersistedMessage[] = [];
    for (const ln of tail) {
      try {
        out.push(JSON.parse(ln) as PersistedMessage);
      } catch {
        /* skip */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface SessionSummary {
  sessionId: string;
  messageCount: number;
  lastMessageAt: string | null;
  sizeBytes: number;
  preview: string;
}

// Per-file summary cache keyed on (path, mtimeMs, size). We re-read a file
// only if the stat fingerprint has changed since the last summary. This
// turns the dashboard's repeat-on-mount call into a stat sweep instead of
// the full O(N*M) read of every JSONL.
interface SummaryCacheEntry {
  fingerprint: string;
  summary: SessionSummary;
}
const summaryCache = new Map<string, SummaryCacheEntry>();

function fingerprint(stat: { mtimeMs: number; size: number }): string {
  return `${stat.mtimeMs.toFixed(0)}|${stat.size}`;
}

export async function listSessions(limit: number = 50): Promise<SessionSummary[]> {
  ensureDir();
  let entries: string[];
  try {
    entries = readdirSync(SESSIONS_DIR).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  // Stat first, sort by mtime descending, then read only the top `limit*2`
  // files (cap covers the case where a few files fail to summarize). The
  // previous implementation read EVERY .jsonl on every call — with 500
  // sessions × 4MB that's gigabytes of cold-cache I/O on the request path.
  type StatEntry = { id: string; full: string; mtimeMs: number; size: number };
  const statted: StatEntry[] = [];
  for (const name of entries) {
    const id = name.replace(/\.jsonl$/, "");
    if (!safeId(id)) continue;
    const full = join(SESSIONS_DIR, name);
    try {
      const st = statSync(full);
      statted.push({ id, full, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* skip */
    }
  }
  statted.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const candidates = statted.slice(0, Math.max(limit * 2, limit + 8));

  const summaries: SessionSummary[] = [];
  for (const c of candidates) {
    const fp = fingerprint(c);
    const cached = summaryCache.get(c.full);
    if (cached && cached.fingerprint === fp) {
      summaries.push(cached.summary);
      continue;
    }
    try {
      const raw = await fsp.readFile(c.full, "utf8");
      const lines = raw.trim().split("\n").filter(Boolean);
      let preview = "";
      let lastTs: string | null = null;
      const firstUserLine = lines.find((ln) => {
        try {
          const m = JSON.parse(ln) as PersistedMessage;
          if (m.role === "user") {
            preview = m.content.slice(0, 120);
            return true;
          }
        } catch {
          /* skip */
        }
        return false;
      });
      if (!firstUserLine) {
        try {
          const m = JSON.parse(lines[0] ?? "") as PersistedMessage;
          preview = m.content.slice(0, 120);
        } catch {
          /* skip */
        }
      }
      try {
        const last = JSON.parse(lines[lines.length - 1] ?? "") as PersistedMessage;
        lastTs = last.ts ?? last.timestamp ?? null;
      } catch {
        /* skip */
      }
      const summary: SessionSummary = {
        sessionId: c.id,
        messageCount: lines.length,
        lastMessageAt: lastTs ?? new Date(c.mtimeMs).toISOString(),
        sizeBytes: c.size,
        preview,
      };
      summaryCache.set(c.full, { fingerprint: fp, summary });
      summaries.push(summary);
    } catch {
      /* skip */
    }
  }
  // Cap cache size so a long-lived dashboard doesn't accumulate stale
  // entries for deleted sessions.
  if (summaryCache.size > 2000) {
    const liveFiles = new Set(statted.map((s) => s.full));
    for (const key of summaryCache.keys()) {
      if (!liveFiles.has(key)) summaryCache.delete(key);
    }
  }
  summaries.sort((a, b) => {
    const at = a.lastMessageAt ? Date.parse(a.lastMessageAt) : 0;
    const bt = b.lastMessageAt ? Date.parse(b.lastMessageAt) : 0;
    return bt - at;
  });
  return summaries.slice(0, limit);
}

/**
 * BUG_AUDIT #044: wrap the unlink in the same in-process (withFileLock) and
 * cross-process (withOsFileLock) locks that appendMessage uses. Without this,
 * a concurrent append can return success while the file is being unlinked,
 * leaving callers with a dangling session reference or a partial write.
 */
export async function deleteSession(rawId: string): Promise<boolean> {
  const id = safeId(rawId);
  if (!id) return false;
  const file = pathFor(id);
  if (!existsSync(file)) return false;
  return await withFileLock(file, async () =>
    withOsFileLock(file, async () => {
      // Re-check existence after acquiring both locks — a concurrent append
      // may have already cleaned up (or the file was never here).
      if (!existsSync(file)) return false;
      try {
        await fsp.unlink(file);
        return true;
      } catch {
        return false;
      }
    }),
  );
}
