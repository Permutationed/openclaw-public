import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withLock, withCrossProcessLock, writeFileAtomic } from "@/lib/x/locks";
import { withOsFileLock } from "@/lib/file-lock";
import {
  appendJsonlLine,
  readJsonlFile,
  rewriteJsonlAtomic,
} from "@/lib/jsonl-store";
import type { Draft, DraftStatus, KbEntry, RawLike, VoiceSettings } from "./types";

/**
 * JSONL stores for the X likes → voice pipeline.
 *
 * Concurrency model mirrors the existing X queue: append paths use plain
 * appendFile under withLock, full rewrites use writeFileAtomic under withLock.
 * Per-line parse so a single corrupt row doesn't take out the whole store.
 */

// File-path getters are functions (not consts) so test mocks that shim
// env.HOME after module init still see the mocked value. Per-call join()
// overhead is negligible.
function dataDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "x-likes");
}

export const LIKES_FILE = (): string => join(dataDir(), "likes.jsonl");
export const KB_FILE = (): string => join(dataDir(), "kb.jsonl");
export const DRAFTS_FILE = (): string => join(dataDir(), "drafts.jsonl");
export const SETTINGS_FILE = (): string => join(dataDir(), "settings.json");
export const GENERATION_LOCK_KEY = "x-likes:generation";

async function ensureDir(): Promise<void> {
  await fsp.mkdir(dataDir(), { recursive: true });
}

// Thin wrappers that ensure the data dir exists before each write — the
// generic helpers in lib/jsonl-store don't create directories on append
// (other call sites manage that themselves).
async function appendJsonl<T>(file: string, item: T): Promise<void> {
  await ensureDir();
  await appendJsonlLine(file, item);
}
const readJsonl = readJsonlFile;
const rewriteJsonl = rewriteJsonlAtomic;

// ──────────────────────────── likes.jsonl ────────────────────────────

export async function readLikes(): Promise<RawLike[]> {
  return readJsonl<RawLike>(LIKES_FILE());
}

/**
 * Find the *newest* known tweet ID by Snowflake numeric ordering. X tweet
 * IDs are time-ordered, so the lexicographically/numerically largest ID is
 * the most recent. Returns undefined if no likes are stored.
 *
 * Use BigInt comparison because tweet IDs are too large for Number.
 *
 * Fixes A5-11 — `pollAndImportLikes` previously used the last row of the
 * append-only file as the "since" anchor, but appends are in candidate
 * (oldest-first within batch) order, so the last row was the oldest of the
 * most recent batch.
 */
export async function findNewestLikeId(): Promise<string | undefined> {
  const all = await readLikes();
  if (!all.length) return undefined;
  // Initialize lazily inside the loop — `BigInt(all[0].tweetId)` outside
  // the try/catch was the missed edge case from POSTFIX-A5-4: a non-numeric
  // first row crashed the whole call.
  let best: bigint | null = null;
  let bestStr: string | undefined;
  for (const like of all) {
    try {
      const n = BigInt(like.tweetId);
      if (best === null || n > best) {
        best = n;
        bestStr = like.tweetId;
      }
    } catch {
      // Skip non-numeric tweetIds defensively.
    }
  }
  return bestStr;
}

/**
 * Append new likes that aren't already in the store. Returns the freshly
 * appended subset. Caller is responsible for deciding what to push into KB.
 *
 * [BUG_AUDIT #122] The previous in-process `withLock` only serialized
 * pollers within ONE node process. Two pollers (cron + manual via UI;
 * dashboard + a CLI script; two dashboards on the same machine) each
 * read the same baseline likes set, both judged the same candidates
 * "new", and both appended duplicate rows — which then propagated to
 * KB via the same broken dedup. Wrap with the OS-level file lock so
 * cross-process callers serialize through the kernel.
 */
export async function appendNewLikes(candidates: RawLike[]): Promise<RawLike[]> {
  if (!candidates.length) return [];
  await ensureDir();
  return withLock(LIKES_FILE(), () =>
    withOsFileLock(LIKES_FILE(), async () => {
      const existing = new Set((await readLikes()).map((l) => l.tweetId));
      const fresh = candidates.filter((c) => !existing.has(c.tweetId));
      for (const item of fresh) await appendJsonl(LIKES_FILE(), item);
      return fresh;
    }, { timeoutMs: 10_000 }),
  );
}

// ──────────────────────────── kb.jsonl ────────────────────────────

export async function readKb(): Promise<KbEntry[]> {
  return readJsonl<KbEntry>(KB_FILE());
}

export async function readIncludedKb(): Promise<KbEntry[]> {
  return (await readKb()).filter((e) => e.status === "included");
}

/**
 * Add a KB entry if no existing entry has the same tweetId. Returns the
 * inserted entry, or null if it was a duplicate.
 *
 * For bulk imports (e.g. an all-time first scrape), prefer
 * `addKbEntries` — it reads kb.jsonl ONCE and appends a filtered batch,
 * vs N read-modify cycles for N items.
 */
export async function addKbEntry(entry: KbEntry): Promise<KbEntry | null> {
  // [BUG_AUDIT #122] OS-level lock so cross-process pollers don't both
  // pass the dedupe and append duplicate KB entries.
  await ensureDir();
  return withLock(KB_FILE(), () =>
    withOsFileLock(KB_FILE(), async () => {
      const existing = await readKb();
      if (existing.some((e) => e.tweetId === entry.tweetId)) return null;
      await appendJsonl(KB_FILE(), entry);
      return entry;
    }, { timeoutMs: 10_000 }),
  );
}

/**
 * Bulk variant: dedupe `entries` against existing KB tweetIds in a single
 * read, then append all survivors in one append-burst under the same lock.
 * O(1) file reads instead of O(N).
 */
export async function addKbEntries(entries: KbEntry[]): Promise<KbEntry[]> {
  if (!entries.length) return [];
  // [BUG_AUDIT #122] OS-level lock so cross-process pollers don't both
  // pass the dedupe and append duplicate KB entries.
  await ensureDir();
  return withLock(KB_FILE(), () =>
    withOsFileLock(KB_FILE(), async () => {
      const existing = new Set((await readKb()).map((e) => e.tweetId));
      const fresh: KbEntry[] = [];
      for (const e of entries) {
        if (existing.has(e.tweetId)) continue;
        existing.add(e.tweetId); // also dedupes within the batch
        fresh.push(e);
      }
      for (const e of fresh) await appendJsonl(KB_FILE(), e);
      return fresh;
    }, { timeoutMs: 10_000 }),
  );
}

export async function setKbStatus(
  id: string,
  status: KbEntry["status"],
): Promise<KbEntry | null> {
  return withLock(KB_FILE(), async () => {
    const all = await readKb();
    const idx = all.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    const updated: KbEntry = {
      ...all[idx],
      status,
      excludedAt: status === "excluded" ? now : all[idx].excludedAt,
      reincludedAt: status === "included" ? now : all[idx].reincludedAt,
    };
    all[idx] = updated;
    await rewriteJsonl(KB_FILE(), all);
    return updated;
  });
}

// ──────────────────────────── drafts.jsonl ────────────────────────────

export async function readDrafts(): Promise<Draft[]> {
  return readJsonl<Draft>(DRAFTS_FILE());
}

export async function readPendingDrafts(): Promise<Draft[]> {
  return (await readDrafts()).filter((d) => d.status === "pending");
}

export async function appendDraft(draft: Draft): Promise<void> {
  // BUG_AUDIT #031: use cross-process lock so concurrent dashboard instances
  // don't interleave draft appends.
  await withCrossProcessLock(DRAFTS_FILE(), async () => {
    await appendJsonl(DRAFTS_FILE(), draft);
  });
}

/**
 * Generic conditional update — kept for callers that don't need a status
 * gate (e.g. backfilling xQueueId after a successful gate hand-off).
 */
export async function updateDraft(
  id: string,
  patch: (d: Draft) => Draft,
): Promise<Draft | null> {
  // BUG_AUDIT #031: cross-process lock for read-check-write cycle.
  return withCrossProcessLock(DRAFTS_FILE(), async () => {
    const all = await readDrafts();
    const idx = all.findIndex((d) => d.id === id);
    if (idx < 0) return null;
    const updated = patch(all[idx]);
    all[idx] = updated;
    await rewriteJsonl(DRAFTS_FILE(), all);
    return updated;
  });
}

export type TransitionResult =
  | { ok: true; draft: Draft }
  | { ok: false; reason: "not_found" | "wrong_status"; draft?: Draft };

/**
 * Atomic conditional state transition. The patch is applied IFF the draft's
 * current status is in `expectedFrom`. The whole read-check-write happens
 * under one file lock so concurrent callers can't both observe the
 * pre-transition state and both proceed.
 *
 * Fixes A5-2 (concurrent approve double-post) and A5-3 (reject overwrites
 * terminal states). Both code paths now route through this helper instead
 * of separate "find then patch" sequences.
 */
export async function transitionDraft(
  id: string,
  expectedFrom: DraftStatus | DraftStatus[],
  patch: (d: Draft) => Draft,
): Promise<TransitionResult> {
  const allowed = new Set<DraftStatus>(
    Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom],
  );
  // BUG_AUDIT #031: cross-process lock so concurrent processes can't both
  // observe the pre-transition state and both proceed with the write.
  return withCrossProcessLock(DRAFTS_FILE(), async () => {
    const all = await readDrafts();
    const idx = all.findIndex((d) => d.id === id);
    if (idx < 0) return { ok: false, reason: "not_found" };
    if (!allowed.has(all[idx].status)) {
      return { ok: false, reason: "wrong_status", draft: all[idx] };
    }
    const updated = patch(all[idx]);
    all[idx] = updated;
    await rewriteJsonl(DRAFTS_FILE(), all);
    return { ok: true, draft: updated };
  });
}

// ──────────────────────────── settings ────────────────────────────

const DEFAULT_SETTINGS: VoiceSettings = {
  enabled: true,
  updatedAt: new Date(0).toISOString(),
};

export class SettingsCorruptError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "SettingsCorruptError";
  }
}

/**
 * Read VOICE settings from disk.
 *
 * Fixes A5-5: distinguish "file not present yet" (legitimate first-run,
 * default to enabled) from "file present but unreadable / unparseable"
 * (corruption, fail closed by THROWING). Callers that want to fail open
 * can catch SettingsCorruptError and fall back; the auto-poster code path
 * fails closed by leaving the throw to bubble.
 */
export async function readSettings(): Promise<VoiceSettings> {
  let raw: string;
  try {
    raw = await fsp.readFile(SETTINGS_FILE(), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return DEFAULT_SETTINGS;
    }
    throw new SettingsCorruptError(
      `cannot read settings: ${(err as Error).message}`,
      err,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SettingsCorruptError(
      `settings.json is malformed: ${(err as Error).message}`,
      err,
    );
  }
  // Runtime shape validation. Without this, `{"enabled":"false"}` parses to
  // a truthy string and silently re-enables VOICE.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    const got = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
    throw new SettingsCorruptError(
      `settings.json must be a plain object, got ${got}`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  if ("enabled" in obj && typeof obj.enabled !== "boolean") {
    throw new SettingsCorruptError(
      `settings.enabled must be a boolean, got ${typeof obj.enabled}`,
    );
  }
  if ("updatedAt" in obj && typeof obj.updatedAt !== "string") {
    throw new SettingsCorruptError(
      `settings.updatedAt must be a string, got ${typeof obj.updatedAt}`,
    );
  }
  return {
    ...DEFAULT_SETTINGS,
    ...(obj as Partial<VoiceSettings>),
  };
}

/**
 * Best-effort variant for read paths that prefer a default over a crash
 * (e.g. surfacing settings to the UI). Returns DEFAULT_SETTINGS on any
 * corruption, but the corruption is swallowed — only use when the caller
 * is OK silently treating corrupt settings as enabled.
 */
export async function readSettingsOrDefault(): Promise<VoiceSettings> {
  try {
    return await readSettings();
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function writeSettings(patch: Partial<VoiceSettings>): Promise<VoiceSettings> {
  return withLock(SETTINGS_FILE(), async () => {
    // Use the safe variant here — if the existing file is corrupt we still
    // want to allow the user to flip the toggle and overwrite it.
    const current = await readSettingsOrDefault();
    const next: VoiceSettings = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await ensureDir();
    await writeFileAtomic(SETTINGS_FILE(), JSON.stringify(next, null, 2));
    return next;
  });
}

// ──────────────────────────── ULID-ish ────────────────────────────

/**
 * Time-ordered ID without a ULID dependency. Sufficient for our use:
 * monotonic-ish primary key for KB and drafts.
 */
export function newId(): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = Math.random().toString(36).slice(2, 12).padStart(10, "0");
  return `${ts}${rand}`.toUpperCase();
}
