import { promises as fsp, statSync } from "node:fs";
import { basename } from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { env } from "@/lib/env";
import type { Actor, ActionType, SessionEvent } from "@/lib/types";
import { getAudit } from "@/lib/audit-log";
import { getKG } from "@/lib/mem0";
import { gbrainPut as defaultGbrainPut, slugFromEvent } from "@/lib/gbrain";

/** Injectable dependencies for processFileInner (for testing). */
export interface WatcherDeps {
  /**
   * BUG_AUDIT #085: injectable gbrain write so tests can count writes.
   * The real impl is `gbrainPut` from @/lib/gbrain. Callers should inject
   * a no-op or spy to verify exactly one write per event.
   */
  gbrainPut?: (input: import("@/lib/gbrain").GbrainPutInput) => Promise<void>;
  /**
   * Injectable audit.record override. If provided, called instead of the
   * real audit db. Returns whether the event is new (true = should write to gbrain).
   */
  auditRecord?: (evt: SessionEvent) => boolean;
}

interface WatcherOptions {
  backfillDays?: number;
}

interface WatcherHandle {
  stop: () => void;
}

interface RawJsonlLine {
  type?: string;
  id?: string;
  uuid?: string;
  parentId?: string;
  parent_id?: string;
  parentUuid?: string;
  sessionId?: string;
  session_id?: string;
  timestamp?: string;
  ts?: string;
  message?: { role?: string; content?: unknown };
  role?: string;
  content?: unknown;
  tool_name?: string;
  toolName?: string;
  tool?: string;
  name?: string;
  args?: unknown;
  arguments?: unknown;
  input?: unknown;
  output?: unknown;
  result?: unknown;
  text?: string;
  cwd?: string;
  [key: string]: unknown;
}

const NON_TRIVIAL_MIN_LEN = 8;

function isWatchable(path: string): boolean {
  if (!path.endsWith(".jsonl")) return false;
  if (path.endsWith(".trajectory.jsonl")) return false;
  if (path.endsWith("-path.json")) return false;
  return true;
}

function deriveSessionId(filePath: string, raw: RawJsonlLine): string {
  return (
    raw.sessionId ??
    raw.session_id ??
    basename(filePath, ".jsonl")
  );
}

/**
 * Parse a timestamp value into ISO. Returns null on unparseable input
 * rather than silently dating the event "now" — bogus events landing in
 * the audit DB with `now` timestamps corrupt forensic ordering.
 */
function safeIso(input: unknown): string | null {
  if (typeof input === "string" && input.length > 0) {
    const d = new Date(input);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof input === "number" && Number.isFinite(input)) {
    const d = new Date(input);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

/**
 * Code-point-aware truncation so we don't slice through a surrogate pair
 * (UTF-16) and corrupt downstream JSON encoding when the event text
 * contains emoji or CJK characters.
 */
function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  // Iterate code points; cap at `n` UTF-16 code units to keep close to the
  // original byte budget without splitting a surrogate.
  let end = n;
  if (end > 0 && end < s.length) {
    const high = s.charCodeAt(end - 1);
    if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  }
  return s.slice(0, end) + "…";
}

function asString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as { text?: unknown; type?: unknown };
          if (typeof p.text === "string") return p.text;
        }
        return JSON.stringify(part);
      })
      .join("");
  }
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function makeEventId(filePath: string, lineOffset: number, raw: RawJsonlLine): string {
  const explicit = raw.id ?? raw.uuid;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  // Deterministic from (filePath, lineOffset) so re-ingest after restart preserves audit dedupe by id.
  return `${basename(filePath)}:${lineOffset}`;
}

/** Bytes of `buf` that constitute complete lines (LF or CRLF terminator); used to advance the offset. */
export function computeConsumedBytes(buf: Buffer): number {
  let consumed = 0;
  const CR = 0x0d;
  const LF = 0x0a;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === LF) {
      consumed = i + 1;
    } else if (buf[i] === CR && i + 1 < buf.length && buf[i + 1] === LF) {
      consumed = i + 2;
      i += 1;
    }
  }
  return consumed;
}

export function mapJsonlLineToEvent(
  raw: RawJsonlLine,
  filePath: string,
  lineOffset: number,
): SessionEvent | null {
  const sessionId = deriveSessionId(filePath, raw);
  const tsParsed = safeIso(raw.timestamp ?? raw.ts);
  // Skip events with unparseable timestamps rather than silently dating
  // them "now" — that pollutes audit DB ordering and breaks forensic
  // analysis. Caller will treat null-from-mapJsonlLineToEvent as a skip.
  if (!tsParsed) return null;
  const timestamp = tsParsed;
  const parentId =
    (raw.parentId as string | undefined) ??
    (raw.parent_id as string | undefined) ??
    (raw.parentUuid as string | undefined) ??
    null;
  const id = makeEventId(filePath, lineOffset, raw);

  const type = raw.type;

  if (type === "session") {
    return {
      id,
      sessionId,
      parentId,
      timestamp,
      actor: "system",
      actionType: "session_start",
      text: typeof raw.cwd === "string" ? `session_start cwd=${raw.cwd}` : "session_start",
      raw,
    };
  }

  if (type === "message") {
    const role = (raw.message?.role ?? raw.role ?? "system") as string;
    const actor: Actor = role === "user" ? "user" : role === "assistant" ? "agent" : "system";
    const content = raw.message?.content ?? raw.content;
    const text = truncate(asString(content), 4000);
    return {
      id,
      sessionId,
      parentId,
      timestamp,
      actor,
      actionType: "message",
      text,
      raw,
    };
  }

  if (type === "tool_use" || type === "tool_call") {
    const toolName =
      (raw.tool_name as string | undefined) ??
      (raw.toolName as string | undefined) ??
      (raw.tool as string | undefined) ??
      (raw.name as string | undefined) ??
      "tool";
    const args = raw.args ?? raw.arguments ?? raw.input;
    const argText = truncate(asString(args), 500);
    return {
      id,
      sessionId,
      parentId,
      timestamp,
      actor: "agent",
      actionType: "tool_call",
      text: `${toolName} ${argText}`.trim(),
      raw,
    };
  }

  if (type === "tool_result") {
    const out = raw.output ?? raw.result ?? raw.content ?? raw.text;
    return {
      id,
      sessionId,
      parentId,
      timestamp,
      actor: "agent",
      actionType: "tool_result",
      text: truncate(asString(out), 500),
      raw,
    };
  }

  // Fallback
  const fallbackText = truncate(asString(raw.text ?? raw.content ?? raw), 1000);
  return {
    id,
    sessionId,
    parentId,
    timestamp,
    actor: "system",
    actionType: "message" as ActionType,
    text: fallbackText,
    raw,
  };
}

interface WatcherState {
  watcher: FSWatcher | null;
  fileOffsets: Map<string, number>;
  cutoffMs: number;
  stopped: boolean;
}

const GBRAIN_RETRY_FILE = (() => {
  const { join } = require("node:path") as typeof import("node:path");
  const { homedir } = require("node:os") as typeof import("node:os");
  return join(homedir(), ".openclaw", "dashboard", "gbrain-retry.jsonl");
})();

async function appendGbrainRetry(
  put: import("@/lib/gbrain").GbrainPutInput,
  eventId: string,
  reason: string,
): Promise<void> {
  try {
    const { appendJsonlLine } = await import("@/lib/file-lock");
    await appendJsonlLine(GBRAIN_RETRY_FILE, {
      eventId,
      put,
      reason,
      ts: new Date().toISOString(),
    });
  } catch {
    /* best-effort */
  }
}

// Per-file processing mutex: chokidar can fire add+change for the same file; gbrain has no event-id dedupe so we serialize.
const fileLocks = new Map<string, Promise<void>>();

// BUG_AUDIT #129 — for tests only: peek at the live mutex map size so the
// test can assert the entry was deleted after a quiescent call.
export function __peekFileLockCountForTests(): number {
  return fileLocks.size;
}

async function processFile(state: WatcherState, filePath: string, deps: WatcherDeps = {}): Promise<void> {
  const prev = fileLocks.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  // Build the chained promise we'll register as the current tail. Keep a
  // local reference so the cleanup step can verify nobody else has chained
  // on top before we delete the entry.
  const ourChain = prev.then(() => next);
  fileLocks.set(filePath, ourChain);
  await prev;
  try {
    await processFileInner(state, filePath, deps);
  } finally {
    release();
    // BUG_AUDIT #129 — delete the entry only when it still points at our
    // chain. If a concurrent processFile() ran after us and chained on
    // top, `fileLocks.get(filePath)` will be its `prev.then(...)` — leave
    // that in place so the next caller still serializes on it.
    if (fileLocks.get(filePath) === ourChain) {
      fileLocks.delete(filePath);
    }
  }
}

async function processFileInner(state: WatcherState, filePath: string, deps: WatcherDeps = {}): Promise<void> {
  if (state.stopped) return;
  if (!isWatchable(filePath)) return;
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    return;
  }
  const audit = getAudit();
  const kg = getKG();
  let offset = state.fileOffsets.get(filePath);
  if (offset === undefined) {
    offset = audit.getWatcherOffset(filePath);
    state.fileOffsets.set(filePath, offset);
  }
  if (offset > size) {
    // file was truncated/rotated; restart from 0
    offset = 0;
  }
  if (offset >= size) return;

  let buf: Buffer;
  try {
    const fh = await fsp.open(filePath, "r");
    try {
      const len = size - offset;
      const out = Buffer.alloc(len);
      await fh.read(out, 0, len, offset);
      buf = out;
    } finally {
      await fh.close();
    }
  } catch (err) {
    console.warn("[watcher] read failed:", filePath, (err as Error).message);
    return;
  }

  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/);
  // If the file did not end with a newline, the last entry is partial; keep its bytes for next pass.
  let consumedBytes = 0;
  /**
   * D#7: bytes safe to commit to the durable offset. Advances ONLY when
   * a line was either skipped (blank/parse-fail) or successfully recorded
   * by audit.record(). When audit.record THROWS, we bail out of the loop
   * and persist the offset at the start of the failed line so the next
   * sweep retries it. Without this, transient sqlite locks silently lost
   * events forever.
   */
  let committedBytes = 0;
  const endsWithNewline = text.endsWith("\n");
  const completeLineCount = endsWithNewline ? lines.length - 1 : Math.max(0, lines.length - 1);
  // When `endsWithNewline === false`, the last entry in `lines` is the
  // partial line — leave its bytes (and no trailing newline) on disk for
  // the next pass.

  for (let i = 0; i < completeLineCount; i += 1) {
    const line = lines[i];
    // Last complete line gets a terminator only if the file actually ended
    // with a newline, OR if there is a partial line after it (its '\n'
    // separator was consumed by the split).
    const isLastComplete = i === completeLineCount - 1;
    const hasTerminator = !isLastComplete || endsWithNewline || lines.length > completeLineCount;
    const lineByteLen = Buffer.byteLength(line, "utf8");
    let terminatorLen = 0;
    if (hasTerminator) {
      // Detect actual on-disk terminator: CR-LF (2 bytes) or LF (1 byte).
      // The text-level split `/\r?\n/` strips both transparently, but the
      // byte-level offset advance must match the bytes that were really
      // there — otherwise CRLF inputs drift the offset by 1 per line and
      // future reads start mid-line. Probe the raw buffer (NOT `text`)
      // because byte indices and code-unit indices diverge for non-ASCII.
      const probe = consumedBytes + lineByteLen;
      const CR = 0x0d;
      const LF = 0x0a;
      if (probe < buf.length && buf[probe] === CR && probe + 1 < buf.length && buf[probe + 1] === LF) {
        terminatorLen = 2;
      } else {
        terminatorLen = 1;
      }
    }
    const lineByteSize = lineByteLen + terminatorLen;
    consumedBytes += lineByteSize;
    if (!line.trim()) {
      // Blank line — safely commit (nothing to audit).
      committedBytes = consumedBytes;
      continue;
    }
    let parsed: RawJsonlLine | null = null;
    try {
      parsed = JSON.parse(line) as RawJsonlLine;
    } catch {
      // Unparseable JSON — skip safely, advance commitment.
      committedBytes = consumedBytes;
      continue;
    }
    if (!parsed) {
      committedBytes = consumedBytes;
      continue;
    }
    const evt = mapJsonlLineToEvent(parsed, filePath, offset + consumedBytes);
    if (!evt) {
      committedBytes = consumedBytes;
      continue;
    }
    // Backfill cutoff
    const ts = new Date(evt.timestamp).getTime();
    if (Number.isFinite(ts) && ts < state.cutoffMs) {
      committedBytes = consumedBytes;
      continue;
    }
    let isNew = false;
    let auditFailed = false;
    try {
      isNew = deps.auditRecord ? deps.auditRecord(evt) : audit.record(evt);
    } catch (err) {
      console.warn("[watcher] audit.record failed:", (err as Error).message);
      auditFailed = true;
    }
    if (auditFailed) {
      // D#7: STOP processing here. Do NOT advance committedBytes past the
      // failed line. Next sweep retries from the start of this line.
      break;
    }
    // Audit succeeded — safe to commit through this line.
    committedBytes = consumedBytes;
    if (isNew && evt.text.length >= NON_TRIVIAL_MIN_LEN) {
      // BUG_AUDIT #085: only ONE canonical gbrain write per event.
      // Previously kg.add() (which calls gbrainPut internally via KGStore._put)
      // AND a direct gbrainPut() call both ran — indexing the same event under
      // two different slugs. Remove kg.add() from this path; gbrainPut is the
      // single authoritative write with the structured event slug.
      const putInput = {
        slug: slugFromEvent(evt),
        frontmatter: {
          type: "event" as const,
          title: evt.id.slice(0, 8),
          actor: evt.actor,
          action_type: evt.actionType,
          session_id: evt.sessionId,
          event_id: evt.id,
          timestamp: evt.timestamp,
          tags: [evt.actor, "event", evt.actionType],
          auto_link: true,
        },
        body: `# ${evt.actionType} by ${evt.actor}\n\n${evt.text}`,
      };
      const gbrainWrite = deps.gbrainPut ?? defaultGbrainPut;
      gbrainWrite(putInput).catch((err) => {
        console.warn("[watcher] gbrain put failed:", (err as Error).message);
        // Persist failed puts to a retry log so transient gbrain outages don't drop lines.
        void appendGbrainRetry(putInput, evt.id, (err as Error).message);
      });
    }
  }

  // D#7: advance to the COMMITTED offset (only past lines that audit
  // accepted), not consumedBytes. If a line failed audit, the next
  // sweep retries it.
  const newOffset = offset + committedBytes;
  state.fileOffsets.set(filePath, newOffset);
  try {
    audit.setWatcherOffset(filePath, newOffset);
  } catch (err) {
    console.warn("[watcher] persist offset failed:", (err as Error).message);
  }
}

/**
 * D#7: test-only helper. Builds a minimal `WatcherState` and runs one
 * sweep against `filePath`, returning the offset persisted (so the test
 * can verify audit-failure preserves the offset at the start of the
 * failed line). Not for production use — callers should go through
 * `processFile` which serializes via the per-file mutex.
 */
export async function __processOnceForTests(
  filePath: string,
): Promise<{ offsetAfter: number }> {
  const state: WatcherState = {
    watcher: null,
    stopped: false,
    fileOffsets: new Map(),
    cutoffMs: 0,
  };
  await processFileInner(state, filePath);
  return { offsetAfter: state.fileOffsets.get(filePath) ?? 0 };
}

/**
 * BUG_AUDIT #085: test-only helper with injectable deps. Runs one sweep
 * against `filePath` with the provided `deps` so tests can spy on gbrain
 * writes without using mock.module().
 */
export async function __processOnceForTestsWithDeps(
  filePath: string,
  deps: WatcherDeps,
): Promise<{ offsetAfter: number }> {
  const state: WatcherState = {
    watcher: null,
    stopped: false,
    fileOffsets: new Map(),
    cutoffMs: 0,
  };
  await processFileInner(state, filePath, deps);
  return { offsetAfter: state.fileOffsets.get(filePath) ?? 0 };
}

/**
 * BUG_AUDIT #129 — exercise the mutex-wrapped `processFile` so a test can
 * verify the per-file lock map drains after quiescence. Bypasses the watcher
 * lifecycle (no chokidar instance) so it's safe to call from unit tests.
 */
export async function __processFileForTests(filePath: string): Promise<void> {
  const state: WatcherState = {
    watcher: null,
    stopped: false,
    fileOffsets: new Map(),
    cutoffMs: 0,
  };
  await processFile(state, filePath);
}

/** Build chokidar options for the current platform (FSEvents on macOS, polling elsewhere). */
export function buildWatcherOptions(platform: NodeJS.Platform): Parameters<typeof chokidar.watch>[1] {
  const isDarwin = platform === "darwin";
  const opts: Parameters<typeof chokidar.watch>[1] = {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 200 },
    persistent: true,
    depth: 1,
    alwaysStat: true,
    ignored: (p: string, stats?: import("node:fs").Stats) => {
      if (!stats) return false;
      if (stats.isDirectory()) return false;
      if (!p.endsWith(".jsonl")) return true;
      if (p.endsWith(".trajectory.jsonl")) return true;
      if (p.includes(".jsonl.bak-")) return true;
      return false;
    },
  };
  if (!isDarwin) {
    opts.usePolling = true;
    opts.interval = 1500;
    opts.binaryInterval = 3000;
  }
  return opts;
}

export async function startWatcher(opts: WatcherOptions = {}): Promise<WatcherHandle> {
  const backfillDays = opts.backfillDays ?? 7;
  const cutoffMs = Date.now() - backfillDays * 24 * 60 * 60 * 1000;
  const state: WatcherState = {
    watcher: null,
    fileOffsets: new Map(),
    cutoffMs,
    stopped: false,
  };

  // chokidar v4 dropped glob expansion — watch the directory directly and
  // filter via the `ignored` callback. Without this, no `add` events fire.
  console.log("[watcher] watching dir:", env.SESSIONS_DIR);
  try {
    const stats = require("node:fs").statSync(env.SESSIONS_DIR);
    console.log("[watcher] dir exists, isDir=", stats.isDirectory(), "mode=", (stats.mode & 0o777).toString(8));
  } catch (e) {
    console.warn("[watcher] dir stat failed:", (e as Error).message);
  }
  const watcherOptions = buildWatcherOptions(process.platform);
  const watcher = chokidar.watch(env.SESSIONS_DIR, watcherOptions);
  state.watcher = watcher;

  const handler = (filePath: string) => {
    console.log("[watcher] event:", filePath);
    processFile(state, filePath).catch((err) => {
      console.warn("[watcher] processFile error:", (err as Error).message);
    });
  };

  watcher.on("add", handler);
  watcher.on("change", handler);
  watcher.on("ready", () => {
    console.log("[watcher] ready, watched paths:", Object.keys(watcher.getWatched()).length);
  });
  watcher.on("error", (err) => {
    console.warn("[watcher] error:", (err as Error).message);
  });

  return {
    stop: () => {
      state.stopped = true;
      void watcher.close().catch(() => undefined);
    },
  };
}
