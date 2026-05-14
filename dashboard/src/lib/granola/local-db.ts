/**
 * Granola local transcript reader.
 *
 * Granola stores its data in a single JSON cache file:
 *   ~/Library/Application Support/Granola/cache-v6.json
 *
 * The file structure is:
 *   { cache: { version: number, state: { documents: {...}, transcripts: {...} } } }
 *
 * documents: Record<docId, DocumentRow> — one entry per meeting
 * transcripts: Record<docId, TranscriptSegment[]> — segments keyed by document id
 *
 * This module is read-only — it never mutates the on-disk file.
 * It returns [] rather than throwing when the file is missing or malformed.
 *
 * Inject a custom root via env var GRANOLA_ROOT (for tests).
 */

import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// ── Public types ────────────────────────────────────────────────────────────

export interface GranolaParticipant {
  /** Display name from PersonEntry. May be empty when only an email is known. */
  name: string;
  /** Lowercased email when present in the cache. May be undefined. */
  email?: string;
}

export interface GranolaTranscript {
  id: string;
  title: string;
  startedAt: string; // ISO 8601
  /**
   * Display-name-only list (legacy field, preserved for callers that
   * still join names into a string). Prefer `participantsDetailed` when
   * you need email identity.
   */
  participants: string[];
  /**
   * BUG_AUDIT #102 (P2): structured `{name, email}` participants. The
   * cache file already exposes both, but `extractParticipants` used to
   * lift names only — leads-people sources/granola.ts then dropped any
   * participant without an email. Carry both fields through so the
   * leads-people extractor sees the email and can attach it to the
   * person row.
   */
  participantsDetailed: GranolaParticipant[];
  text: string;
  attendeeNotes?: string;
}

// ── Internal schema types ───────────────────────────────────────────────────

interface TranscriptSegment {
  id: string;
  document_id: string;
  start_timestamp: string;
  end_timestamp: string;
  text: string;
  source: string;
  is_final: boolean;
  transcriber_user_id: string | null;
}

interface PersonEntry {
  name?: string;
  email?: string;
}

interface PeopleField {
  creator?: PersonEntry | null;
  attendees?: PersonEntry[] | null;
}

interface DocumentRow {
  id: string;
  title?: string | null;
  created_at?: string | null;
  notes_plain?: string | null;
  people?: PeopleField | null;
}

interface CacheState {
  documents: Record<string, DocumentRow>;
  transcripts: Record<string, TranscriptSegment[]>;
}

interface CacheFile {
  cache: {
    version?: number;
    state: CacheState;
  };
}

// ── Path helpers ────────────────────────────────────────────────────────────

function granolaRoot(): string {
  return (
    process.env.GRANOLA_ROOT ??
    path.join(homedir(), "Library", "Application Support", "Granola")
  );
}

function cacheFilePath(): string {
  return path.join(granolaRoot(), "cache-v6.json");
}

// ── Warn-once guard ──────────────────────────────────────────────────────────

const _warnedSet = new Set<string>();

function warnOnce(key: string, msg: string): void {
  if (process.env.OPENCLAW_SUPPRESS_PROBE_WARNINGS === "1") {
    return;
  }
  if (!_warnedSet.has(key)) {
    _warnedSet.add(key);
    console.warn(msg);
  }
}

// exported for tests to reset the warn-once guard
export function _resetWarnOnce(): void {
  _warnedSet.clear();
}

// ── Parser ───────────────────────────────────────────────────────────────────

function extractParticipants(people: PeopleField | null | undefined): string[] {
  if (!people) return [];
  const names: string[] = [];

  if (people.creator?.name) names.push(people.creator.name);
  if (Array.isArray(people.attendees)) {
    for (const a of people.attendees) {
      if (a?.name) names.push(a.name);
    }
  }
  return names;
}

/**
 * BUG_AUDIT #102 (P2): preserve structured participant emails. Returns
 * one entry per attendee/creator with whichever fields the cache has.
 * Entries without a name AND without an email are dropped — they're
 * useless to downstream consumers and can otherwise inflate counts.
 */
function extractParticipantsDetailed(
  people: PeopleField | null | undefined,
): GranolaParticipant[] {
  if (!people) return [];
  const out: GranolaParticipant[] = [];
  const push = (entry: PersonEntry | null | undefined) => {
    if (!entry) return;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const email =
      typeof entry.email === "string" && entry.email.trim()
        ? entry.email.toLowerCase().trim()
        : undefined;
    if (!name && !email) return;
    out.push({ name, email });
  };
  push(people.creator);
  if (Array.isArray(people.attendees)) {
    for (const a of people.attendees) push(a);
  }
  return out;
}

function buildTranscriptText(segments: TranscriptSegment[]): string {
  // C#21: malformed cache files can include null/non-object entries in
  // the segment array (cache-v6.json corruption seen in the wild). Guard
  // every property access. Entries that aren't real objects are simply
  // dropped — we want to surface a partial transcript rather than
  // refuse the whole document.
  return segments
    .filter((s): s is TranscriptSegment =>
      typeof s === "object" &&
      s !== null &&
      typeof (s as TranscriptSegment).is_final === "boolean" &&
      typeof (s as TranscriptSegment).text === "string" &&
      typeof (s as TranscriptSegment).start_timestamp === "string"
    )
    .filter((s) => s.is_final && s.text.trim())
    .sort((a, b) => a.start_timestamp.localeCompare(b.start_timestamp))
    .map((s) => s.text.trim())
    .join(" ");
}

function parseDocument(
  docId: string,
  doc: DocumentRow,
  segments: TranscriptSegment[],
): GranolaTranscript | null {
  const startedAt = doc.created_at;

  if (!startedAt || typeof startedAt !== "string") {
    warnOnce(
      `doc:missing-date:${docId}`,
      `[granola] skipping document ${docId}: missing or invalid created_at`,
    );
    return null;
  }

  const parsed = Date.parse(startedAt);
  if (isNaN(parsed)) {
    warnOnce(
      `doc:bad-date:${docId}`,
      `[granola] skipping document ${docId}: unparseable created_at "${startedAt}"`,
    );
    return null;
  }

  return {
    id: docId,
    title: typeof doc.title === "string" ? doc.title.trim() : "",
    startedAt,
    participants: extractParticipants(doc.people),
    participantsDetailed: extractParticipantsDetailed(doc.people),
    text: buildTranscriptText(segments),
    attendeeNotes:
      typeof doc.notes_plain === "string" && doc.notes_plain.trim()
        ? doc.notes_plain.trim()
        : undefined,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Read all Granola transcripts whose meeting started at or after `since`.
 *
 * @param since - ISO 8601 string (e.g. "2026-05-01T00:00:00.000Z")
 * @returns Array of GranolaTranscript, sorted by startedAt ascending.
 *          Returns [] if Granola is not installed or the cache is malformed.
 */
export async function readTranscriptsSince(
  since: string,
): Promise<GranolaTranscript[]> {
  // BUG_AUDIT #103 (P2): parse `since` once. NaN is acceptable — it
  // disables the per-doc filter and falls back to "include everything".
  const sinceMs = Date.parse(since);
  const cachePath = cacheFilePath();

  try {
    await access(cachePath);
  } catch {
    warnOnce(
      "missing-cache-file",
      `[granola] no local DB found at ${granolaRoot()}`,
    );
    return [];
  }

  let raw: string;
  try {
    raw = await readFile(cachePath, "utf-8");
  } catch (err) {
    console.warn(`[granola] failed to read cache file: ${(err as Error).message}`);
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn("[granola] cache-v6.json is not valid JSON");
    return [];
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("cache" in parsed) ||
    typeof (parsed as Record<string, unknown>).cache !== "object"
  ) {
    warnOnce(
      "schema:missing-cache",
      "[granola] schema mismatch — expected { cache: { state: ... } }, got unexpected shape",
    );
    return [];
  }

  const file = parsed as CacheFile;
  const state = file.cache?.state;

  if (typeof state !== "object" || state === null) {
    warnOnce(
      "schema:missing-cache-state",
      "[granola] schema mismatch — cache.state is missing",
    );
    return [];
  }

  const stateKeys = Object.keys(state);
  const missing = (["documents", "transcripts"] as const).filter(
    (k) => !stateKeys.includes(k),
  );
  if (missing.length > 0) {
    const got = stateKeys.join(", ") || "(none)";
    warnOnce(
      "schema:missing-state-keys",
      `[granola] schema mismatch — expected keys documents, transcripts, got ${got}`,
    );
    return [];
  }

  const { documents, transcripts } = state;

  if (typeof documents !== "object" || documents === null) {
    warnOnce(
      "schema:documents-not-object",
      "[granola] schema mismatch — documents is not an object",
    );
    return [];
  }

  const results: GranolaTranscript[] = [];

  for (const [docId, doc] of Object.entries(documents)) {
    if (typeof doc !== "object" || doc === null) {
      console.warn(`[granola] skipping non-object document entry ${docId}`);
      continue;
    }

    const docRow = doc as DocumentRow;
    // C#21: filter the segments array down to genuine objects up-front so
    // downstream consumers (buildTranscriptText, future readers) don't
    // need to repeat the same null-safety checks.
    const rawSegments = Array.isArray(transcripts?.[docId])
      ? (transcripts[docId] as unknown[])
      : [];
    const segments: TranscriptSegment[] = rawSegments.filter(
      (s): s is TranscriptSegment => typeof s === "object" && s !== null,
    );

    const transcript = parseDocument(docId, docRow, segments);
    if (!transcript) continue;

    // BUG_AUDIT #103 (P2): compare numerically. ISO strings with mixed
    // offsets (e.g. "2026-05-01T00:00:00-07:00" vs
    // "2026-05-01T08:00:00Z") sort lexically out of true-order, so the
    // watermark could either skip or replay records around DST/offset
    // boundaries. Parse both sides to ms.
    const startedMs = Date.parse(transcript.startedAt);
    if (Number.isFinite(startedMs) && Number.isFinite(sinceMs) && startedMs < sinceMs) {
      continue;
    }

    results.push(transcript);
  }

  // Numeric sort by parsed timestamp; fall back to lexical compare for
  // the (rare) entries with unparseable startedAt to keep ordering
  // deterministic.
  results.sort((a, b) => {
    const aMs = Date.parse(a.startedAt);
    const bMs = Date.parse(b.startedAt);
    if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs - bMs;
    return a.startedAt.localeCompare(b.startedAt);
  });

  return results;
}
