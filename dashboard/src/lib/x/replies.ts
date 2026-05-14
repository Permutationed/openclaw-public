import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withLock } from "@/lib/x/locks";
import {
  appendJsonlLine,
  readJsonlFile,
  rewriteJsonlAtomic,
} from "@/lib/jsonl-store";

export interface ReplySuggestion {
  id: string;
  mentionId: string;
  mentionTweetId: string;
  authorHandle: string;
  authorName: string;
  originalText: string;
  originalUrl: string;
  suggestedReply: string;
  confidence: number;
  usedKbIds: string[];
  /**
   * `sending` is a transient claim state set by the API route the moment
   * before it hands the body to the gate (`enqueueAndRoute`). It exists to
   * close the concurrent-send window: two POSTs racing both observe
   * `pending` under the old code and both fire `enqueueAndRoute`, double-
   * posting. With the atomic transition `pending → sending` (BUG-C-10),
   * the second caller observes `sending` and 409s. The terminal status is
   * then mapped from `outcome.outcome` (BUG-C-11): auto_sent /
   * approved_sent / draft_kept → "sent"; pending_approval → leave as
   * "sending" so the background approval flow's eventual success or
   * denial reconciles via a follow-up status write; denied / paused /
   * auto_failed → "error".
   */
  status: "pending" | "sending" | "sent" | "skipped" | "error";
  createdAt: string;
  sentAt?: string;
  errorMessage?: string;
}

// Function-getters (not consts) so test mocks that shim env.HOME after
// module init still see the mocked value. Mirrors x-likes/store.ts.
function dataDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "x");
}

export const REPLIES_FILE = (): string => join(dataDir(), "replies.jsonl");
export const MUTE_KEYWORDS_FILE = (): string => join(dataDir(), "mute-keywords.txt");

async function ensureDir(): Promise<void> {
  await fsp.mkdir(dataDir(), { recursive: true });
}

export async function appendSuggestion(s: ReplySuggestion): Promise<void> {
  await withLock(REPLIES_FILE(), async () => {
    await ensureDir();
    await appendJsonlLine(REPLIES_FILE(), s);
  });
}

export async function readAll(): Promise<ReplySuggestion[]> {
  return readJsonlFile<ReplySuggestion>(REPLIES_FILE());
}

export async function setSuggestionStatus(
  id: string,
  status: ReplySuggestion["status"],
  errorMessage?: string,
): Promise<ReplySuggestion | null> {
  return withLock(REPLIES_FILE(), async () => {
    const all = await readJsonlFile<ReplySuggestion>(REPLIES_FILE());
    const idx = all.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const updated: ReplySuggestion = {
      ...all[idx],
      status,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(status === "sent" ? { sentAt: new Date().toISOString() } : {}),
    };
    all[idx] = updated;
    await rewriteJsonlAtomic(REPLIES_FILE(), all);
    return updated;
  });
}

export async function updateSuggestion(
  id: string,
  patch: (s: ReplySuggestion) => ReplySuggestion,
): Promise<ReplySuggestion | null> {
  return withLock(REPLIES_FILE(), async () => {
    const all = await readJsonlFile<ReplySuggestion>(REPLIES_FILE());
    const idx = all.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const updated = patch(all[idx]);
    all[idx] = updated;
    await rewriteJsonlAtomic(REPLIES_FILE(), all);
    return updated;
  });
}

export type SuggestionTransitionResult =
  | { ok: true; suggestion: ReplySuggestion }
  | { ok: false; reason: "not_found" | "wrong_status"; suggestion?: ReplySuggestion };

/**
 * Atomic conditional state transition for a reply suggestion. The patch is
 * applied IFF the current status is in `expectedFrom`. The whole
 * read-check-write happens under one file lock so two concurrent send
 * requests can't both observe `pending` and both proceed to
 * `enqueueAndRoute` (BUG-C-10 — concurrent send double-post).
 *
 * Mirrors the `transitionDraft` pattern in `lib/x-likes/store.ts`.
 */
export async function transitionSuggestion(
  id: string,
  expectedFrom: ReplySuggestion["status"] | ReplySuggestion["status"][],
  patch: (s: ReplySuggestion) => ReplySuggestion,
): Promise<SuggestionTransitionResult> {
  const allowed = new Set<ReplySuggestion["status"]>(
    Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom],
  );
  return withLock(REPLIES_FILE(), async () => {
    const all = await readJsonlFile<ReplySuggestion>(REPLIES_FILE());
    const idx = all.findIndex((s) => s.id === id);
    if (idx < 0) return { ok: false, reason: "not_found" };
    if (!allowed.has(all[idx].status)) {
      return { ok: false, reason: "wrong_status", suggestion: all[idx] };
    }
    const updated = patch(all[idx]);
    all[idx] = updated;
    await rewriteJsonlAtomic(REPLIES_FILE(), all);
    return { ok: true, suggestion: updated };
  });
}

export async function getPending(limit?: number): Promise<ReplySuggestion[]> {
  const all = await readAll();
  const pending = all
    .filter((s) => s.status === "pending")
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return typeof limit === "number" ? pending.slice(0, limit) : pending;
}

export async function getMutedKeywords(): Promise<string[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(MUTE_KEYWORDS_FILE(), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export async function addMutedKeyword(keyword: string): Promise<void> {
  const trimmed = keyword.trim();
  if (!trimmed) return;
  await withLock(MUTE_KEYWORDS_FILE(), async () => {
    await ensureDir();
    const existing = await getMutedKeywords();
    const lc = trimmed.toLowerCase();
    if (existing.some((k) => k.toLowerCase() === lc)) return;
    // Append-only with leading newline if file already has content but no
    // trailing newline. Use readFile to detect trailing-newline state since
    // getMutedKeywords strips it.
    let needsLeadingNewline = false;
    try {
      const raw = await fsp.readFile(MUTE_KEYWORDS_FILE(), "utf8");
      if (raw.length > 0 && !raw.endsWith("\n")) needsLeadingNewline = true;
    } catch {
      // ENOENT — fresh file, no leading newline needed
    }
    const line = (needsLeadingNewline ? "\n" : "") + trimmed + "\n";
    await fsp.appendFile(MUTE_KEYWORDS_FILE(), line, "utf8");
  });
}
