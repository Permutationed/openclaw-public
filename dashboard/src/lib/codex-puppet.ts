import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, readdirSync, type Dirent } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { env } from "@/lib/env";

const execFileP = promisify(execFile);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PuppetStep {
  step: string;
  ok: boolean;
  ms: number;
}

export interface PuppetResult {
  screenshot: string;
  durationMs: number;
  steps: PuppetStep[];
}

interface PeekabooJson {
  success?: boolean;
  error?: string;
  data?: unknown;
  [key: string]: unknown;
}

interface PeekabooWindowList {
  windows?: Array<{
    window_title?: string;
    bounds?: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    };
  }>;
}

async function peekaboo(
  args: string[],
  label: string,
  steps: PuppetStep[],
): Promise<{ ok: boolean; data: PeekabooJson }> {
  const r = await peekabooRaw(args);
  steps.push({ step: label, ok: r.ok, ms: r.ms });
  return { ok: r.ok, data: r.data };
}

async function peekabooRaw(
  args: string[],
): Promise<{ ok: boolean; data: PeekabooJson; ms: number }> {
  const start = Date.now();
  try {
    // D#10: per-call hard timeout — without this, a stuck GUI automation
    // step (switch/click/paste/screenshot) blocks indefinitely outside
    // the caller's `maxWaitMs` budget.
    const { stdout } = await execFileP(env.PEEKABOO_BIN, args, {
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
    });
    let data: PeekabooJson = {};
    try {
      data = JSON.parse(stdout) as PeekabooJson;
    } catch {
      data = { success: true, raw: stdout };
    }
    const ok = data.success !== false;
    return { ok, data, ms: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - start,
      data: { success: false, error: String((err as Error)?.message ?? err) },
    };
  }
}

/**
 * Drive the Codex.app GUI via peekaboo to run a single prompt.
 * Captures a screenshot at the end. Bails on the first failed step.
 */
export interface PuppetCodexOpts {
  /** Maximum settle wait. Default 25s. Long-running runbook flows pass much higher. */
  maxWaitMs?: number;
  /** Minimum settle wait before polling. Default 2s. */
  minWaitMs?: number;
  /** Poll interval. Default 1.5s. */
  pollIntervalMs?: number;
  /**
   * If set, polling waits for this file to exist and contain `markerText`
   * (or any non-empty content if markerText is omitted) instead of the
   * pixel-hash settle heuristic. Used by long runbook flows that write a
   * status file when complete.
   */
  watchPath?: string;
  markerText?: string;
}

export async function puppetCodex(
  prompt: string,
  opts: PuppetCodexOpts = {},
): Promise<PuppetResult> {
  const watcherCallId = `puppet-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const { startWatching } = await import("@/lib/permission-watcher");
    startWatching(watcherCallId, "puppet_codex");
  } catch {
    /* watcher import / wiring failure must not break codex puppeteering */
  }
  try {
    return await puppetCodexInner(prompt, opts);
  } finally {
    try {
      const { stopWatching } = await import("@/lib/permission-watcher");
      stopWatching(watcherCallId);
    } catch {
      /* ignore */
    }
  }
}

async function puppetCodexInner(
  prompt: string,
  opts: PuppetCodexOpts = {},
): Promise<PuppetResult> {
  const start = Date.now();
  const steps: PuppetStep[] = [];
  // BUG #35: seconds-resolution timestamp + pid-only polling path could
  // collide across concurrent runs in the same node process. Use a unique
  // suffix for both the final screenshot and the polling temp file.
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const runsDir = env.RUNS_DIR;
  await mkdir(runsDir, { recursive: true });
  const screenshot = join(runsDir, `codex-${runId}.png`);
  const baselineSessions = readCodexSessionIndex();

  const sequence: Array<{
    label: string;
    args: string[];
    sleepAfterMs?: number;
  }> = [
    { label: "switch to Codex", args: ["app", "switch", "--to", "Codex", "--json"], sleepAfterMs: 250 },
  ];

  for (const s of sequence) {
    const { ok } = await peekaboo(s.args, s.label, steps);
    if (!ok) {
      return {
        screenshot,
        durationMs: Date.now() - start,
        steps,
      };
    }
    if (s.sleepAfterMs) await sleep(s.sleepAfterMs);
  }

  const opened = await openCodexNewChat(steps);
  if (!opened) {
    return {
      screenshot,
      durationMs: Date.now() - start,
      steps,
    };
  }

  const focused = await clickCodexComposer(steps);
  if (!focused) {
    return {
      screenshot,
      durationMs: Date.now() - start,
      steps,
    };
  }

  for (const s of [
    // peekaboo paste = atomic clipboard set + Cmd+V + restore. Instant
    // regardless of prompt length.
    { label: "paste prompt", args: ["paste", prompt, "--app", "Codex", "--json"], sleepAfterMs: 100 },
    // Press return — Codex starts generating. We screenshot once after a
    // short minimum wait, then loop below to wait for the response to settle.
    { label: "press return", args: ["press", "return", "--json"], sleepAfterMs: 1500 },
  ]) {
    const { ok } = await peekaboo(s.args, s.label, steps);
    if (!ok) {
      return {
        screenshot,
        durationMs: Date.now() - start,
        steps,
      };
    }
    if (s.sleepAfterMs) await sleep(s.sleepAfterMs);
  }

  const inferredMarker = inferCompletionMarker(prompt);
  const maxWaitMs = opts.maxWaitMs ?? 120_000;
  const minWaitMs = opts.minWaitMs ?? 2_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_500;
  const watchPath = opts.watchPath ?? inferredMarker?.watchPath;
  const markerText = opts.markerText ?? inferredMarker?.markerText;

  if (watchPath) {
    await waitForFileMarker(
      steps,
      watchPath,
      markerText,
      minWaitMs,
      maxWaitMs,
      pollIntervalMs,
    );
  } else {
    await waitForCodexSessionComplete(
      steps,
      prompt,
      baselineSessions,
      minWaitMs,
      maxWaitMs,
      pollIntervalMs,
    );
  }

  await peekaboo(
    ["image", "--path", screenshot, "--mode", "screen", "--json"],
    "screenshot",
    steps,
  );

  return {
    screenshot,
    durationMs: Date.now() - start,
    steps,
  };
}

async function openCodexNewChat(steps: PuppetStep[]): Promise<boolean> {
  const sidebar = await peekabooRaw([
    "click",
    "New chat",
    "--app",
    "Codex",
    "--wait-for",
    "2500",
    "--json",
  ]);
  if (sidebar.ok) {
    steps.push({ step: "open new chat", ok: true, ms: sidebar.ms });
    await sleep(350);
    return true;
  }

  const hotkey = await peekabooRaw(["hotkey", "cmd,n", "--json"]);
  steps.push({
    step: "open new chat (hotkey fallback)",
    ok: hotkey.ok,
    ms: sidebar.ms + hotkey.ms,
  });
  if (hotkey.ok) await sleep(350);
  return hotkey.ok;
}

async function clickCodexComposer(steps: PuppetStep[]): Promise<boolean> {
  const start = Date.now();
  const { ok, data } = await peekaboo(
    ["window", "list", "--app", "Codex", "--json"],
    "locate Codex window",
    steps,
  );
  if (!ok) return false;

  const windowData = data.data as PeekabooWindowList | undefined;
  const win = windowData?.windows?.find((w) => {
    const b = w.bounds;
    return !!b && Number(b.width) > 600 && Number(b.height) > 400;
  });
  const bounds = win?.bounds;
  const x = finiteNumber(bounds?.x);
  const y = finiteNumber(bounds?.y);
  const width = finiteNumber(bounds?.width);
  const height = finiteNumber(bounds?.height);
  const coords =
    x !== null && y !== null && width !== null && height !== null
      ? {
          // On the Codex new-chat screen the composer is centered; the text
          // area starts slightly left of center. Deriving from live bounds is
          // more robust than the old global CODEX_INPUT_X/Y defaults.
          x: Math.round(x + width * 0.55),
          y: Math.round(y + height * 0.49),
        }
      : { x: env.CODEX_INPUT_X, y: env.CODEX_INPUT_Y };

  const clicked = await peekaboo(
    [
      "click",
      "--coords",
      `${coords.x},${coords.y}`,
      "--app",
      "Codex",
      "--json",
    ],
    `click input field (${coords.x},${coords.y})`,
    steps,
  );
  steps.push({
    step: "computed composer focus",
    ok: clicked.ok,
    ms: Date.now() - start,
  });
  if (clicked.ok) await sleep(100);
  return clicked.ok;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface CodexSessionIndexEntry {
  id: string;
  thread_name?: string;
  updated_at?: string;
}

function readCodexSessionIndex(): Map<string, CodexSessionIndexEntry> {
  const path = join(env.HOME, ".codex", "session_index.jsonl");
  const out = new Map<string, CodexSessionIndexEntry>();
  try {
    const raw = readFileSync(path, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as CodexSessionIndexEntry;
        if (entry.id) out.set(entry.id, entry);
      } catch {
        /* ignore malformed session-index line */
      }
    }
  } catch {
    /* Codex may not have written an index yet */
  }
  return out;
}

async function waitForCodexSessionComplete(
  steps: PuppetStep[],
  prompt: string,
  baseline: Map<string, CodexSessionIndexEntry>,
  minWaitMs: number,
  maxWaitMs: number,
  pollIntervalMs: number,
): Promise<void> {
  const start = Date.now();
  await sleep(minWaitMs);
  while (Date.now() - start < maxWaitMs) {
    const current = readCodexSessionIndex();
    const candidate = latestNewOrUpdatedSession(current, baseline);
    if (candidate) {
      const sessionFile = findCodexSessionFile(candidate.id);
      const completion = sessionFile ? readCodexTaskCompletion(sessionFile) : null;
      if (completion?.complete) {
        // BUG_AUDIT #047 — previously this only flagged the synthetic
        // `exit 99` test pattern as failure; any other non-zero tool-call
        // exit silently passed. Now we treat ANY tool-call exit_code != 0
        // recorded in the session JSONL as a failed task. The task_complete
        // event still has to fire, but a failed tool call produces ok:false
        // so callers don't ship broken state on green.
        const exitFailure = completion.failedExitCode !== null;
        const stepMsg = exitFailure
          ? `codex task completed with tool failure exit ${completion.failedExitCode} (${candidate.id})`
          : `codex task complete (${candidate.id})`;
        steps.push({
          step: stepMsg,
          ok: !exitFailure,
          ms: Date.now() - start,
        });
        return;
      }
    }
    await sleep(pollIntervalMs);
  }
  steps.push({
    step: "codex task completion timeout",
    ok: false,
    ms: Date.now() - start,
  });
}

function latestNewOrUpdatedSession(
  current: Map<string, CodexSessionIndexEntry>,
  baseline: Map<string, CodexSessionIndexEntry>,
): CodexSessionIndexEntry | null {
  let best: CodexSessionIndexEntry | null = null;
  let bestTime = 0;
  for (const entry of current.values()) {
    const prev = baseline.get(entry.id);
    if (prev?.updated_at === entry.updated_at) continue;
    const t = Date.parse(entry.updated_at ?? "");
    const score = Number.isFinite(t) ? t : 0;
    if (!best || score >= bestTime) {
      best = entry;
      bestTime = score;
    }
  }
  return best;
}

function findCodexSessionFile(id: string): string | null {
  const root = join(env.HOME, ".codex", "sessions");
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.includes(id) && entry.name.endsWith(".jsonl")) return full;
    }
  }
  return null;
}

export interface CodexTaskCompletion {
  complete: boolean;
  message: string;
  raw: string;
  /**
   * BUG_AUDIT #047 — first non-zero `exit_code` recorded in any
   * `custom_tool_call_output` payload in the session JSONL. `null` if
   * no failed tool call was observed. Tracks first-failure rather than
   * last so the reported code is meaningful even when later commands
   * mask earlier failures.
   */
  failedExitCode: number | null;
}

export function readCodexTaskCompletion(file: string): CodexTaskCompletion | null {
  try {
    const raw = readFileSync(file, "utf8");
    return parseCodexTaskCompletion(raw);
  } catch {
    return null;
  }
}

/**
 * Pure-function variant of `readCodexTaskCompletion` for tests. Walks the
 * JSONL once, capturing the task_complete message and the first failing
 * tool-call exit code.
 */
export function parseCodexTaskCompletion(raw: string): CodexTaskCompletion | null {
  let message = "";
  let failedExitCode: number | null = null;
  let taskComplete = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        payload?: {
          type?: string;
          last_agent_message?: string;
          output?: string;
        };
      };
      // Tool-call exit codes are nested in custom_tool_call_output payloads
      // (the `output` field is itself a JSON string). Record the first
      // non-zero exit and keep scanning so we still see task_complete below.
      if (
        failedExitCode === null &&
        event.type === "response_item" &&
        event.payload?.type === "custom_tool_call_output" &&
        typeof event.payload.output === "string"
      ) {
        try {
          const o = JSON.parse(event.payload.output) as {
            metadata?: { exit_code?: unknown };
          };
          const code = o?.metadata?.exit_code;
          if (typeof code === "number" && Number.isFinite(code) && code !== 0) {
            failedExitCode = code;
          }
        } catch {
          /* tool_call output not JSON — leave failedExitCode unchanged */
        }
      }
      if (event.type === "event_msg" && event.payload?.type === "task_complete") {
        message = event.payload.last_agent_message ?? "";
        taskComplete = true;
      }
    } catch {
      /* ignore malformed session line */
    }
  }
  if (!taskComplete) return null;
  return { complete: true, message, raw, failedExitCode };
}

function inferCompletionMarker(prompt: string): { watchPath: string; markerText?: string } | null {
  const pathMatch =
    prompt.match(/>\s*(\/tmp\/[^\s`'"]+)/) ??
    prompt.match(/\bto\s+(\/tmp\/[^\s`'"]+)/i);
  if (!pathMatch) return null;
  const watchPath = pathMatch[1].replace(/[).,;:]+$/, "");
  const markerMatch =
    prompt.match(/literal string\s+['"`]([^'"`]+)['"`]/i) ??
    prompt.match(/\becho\s+([A-Z0-9_:-]{8,})\b/);
  return { watchPath, markerText: markerMatch?.[1] };
}

// Exported for tests — not part of the puppet's external contract.
export interface MarkerBaseline {
  exists: boolean;
  mtimeMs: number;
  content: string;
}

export function snapshotMarkerBaseline(watchPath: string, fs: typeof import("node:fs")): MarkerBaseline {
  try {
    const stat = fs.statSync(watchPath);
    let content = "";
    try {
      content = fs.readFileSync(watchPath, "utf8");
    } catch {
      content = "";
    }
    return { exists: true, mtimeMs: stat.mtimeMs, content };
  } catch {
    return { exists: false, mtimeMs: 0, content: "" };
  }
}

/**
 * BUG_AUDIT #048 — decide whether a polled marker indicates the *current*
 * codex run completed, not just that the file happens to exist. We only
 * accept a marker as "hit" when:
 *
 *   1. The file did not exist at run start, OR
 *   2. The file's mtime has advanced since baseline, AND the content
 *      is materially different (or contains markerText that wasn't in
 *      the baseline content).
 *
 * Without this, a stale marker file from a previous run causes
 * `puppetCodex` to return success before Codex has done anything.
 */
export function isMarkerHit(
  baseline: MarkerBaseline,
  current: { exists: boolean; mtimeMs: number; content: string },
  markerText: string | undefined,
): boolean {
  if (!current.exists) return false;
  if (markerText) {
    if (!current.content.includes(markerText)) return false;
    if (!baseline.exists) return true;
    if (baseline.content.includes(markerText) && current.mtimeMs <= baseline.mtimeMs) {
      // marker text was already present before the run started AND nothing
      // has been rewritten since — treat as stale.
      return false;
    }
    return true;
  }
  // No marker text — accept any non-empty content that wasn't already there.
  if (current.content.trim().length === 0) return false;
  if (!baseline.exists) return true;
  if (current.mtimeMs > baseline.mtimeMs) return true;
  return current.content !== baseline.content;
}

async function waitForFileMarker(
  steps: PuppetStep[],
  watchPath: string,
  markerText: string | undefined,
  minWaitMs: number,
  maxWaitMs: number,
  pollIntervalMs: number,
): Promise<void> {
  const fs = await import("node:fs");
  const baseline = snapshotMarkerBaseline(watchPath, fs);
  const start = Date.now();
  await sleep(minWaitMs);
  while (Date.now() - start < maxWaitMs) {
    const current = snapshotMarkerBaseline(watchPath, fs);
    if (isMarkerHit(baseline, current, markerText)) {
      steps.push({
        step: `file marker hit (${watchPath})`,
        ok: true,
        ms: Date.now() - start,
      });
      return;
    }
    await sleep(pollIntervalMs);
  }
  steps.push({
    step: `file marker timeout (${watchPath})`,
    ok: false,
    ms: Date.now() - start,
  });
}
