import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { env } from "@/lib/env";
import { spawnWithStdinBody } from "@/lib/spawn-safe";
import type { SessionEvent } from "@/lib/types";

const execFileP = promisify(execFile);

// Injectable spawn for tests — avoids bun:test `mock.module` registry bleed
// from sibling test files that mock '../spawn-safe'. Production code passes
// no override and uses the real `spawnWithStdinBody`.
type SpawnFn = typeof spawnWithStdinBody;
export interface GbrainTestOverrides {
  spawnWithStdinBody?: SpawnFn;
}

// The gbrain CLI is a `.ts` file with shebang `#!/usr/bin/env bun`. When
// spawned by a launchd-managed process whose PATH doesn't include `~/.bun/bin`
// (the default Apple-provided PATH doesn't), the kernel resolves the shebang,
// hits `env`, and `env` fails to find `bun`. Inject the bun bin dir at the
// front of the child PATH so spawn works regardless of how the parent was
// launched.
const BUN_BIN_DIR = join(env.HOME, ".bun", "bin");
const childPathWithBun = (() => {
  const current = process.env.PATH ?? "";
  if (current.split(":").includes(BUN_BIN_DIR)) return current;
  return current ? `${BUN_BIN_DIR}:${current}` : BUN_BIN_DIR;
})();

export interface GbrainResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface GbrainStats {
  pages: number;
  chunks: number;
  embedded: number;
  links: number;
  tags: number;
  timeline: number;
  byType: Record<string, number>;
}

export interface GbrainPage {
  slug: string;
  frontmatter: Record<string, unknown>;
  markdown: string;
}

export interface GbrainHit {
  score: number;
  slug: string;
  snippet: string;
}

export interface GbrainDoctor {
  status: "ok" | "warnings" | "error" | "unknown";
  healthScore: number;
  checks: Array<{ name: string; status: string; message?: string }>;
}

/**
 * Process-global mutex around the gbrain CLI. PGLite holds an exclusive
 * file lock on the brain DB; running two gbrain children in parallel
 * inside this process would just timeout against ourselves. Serialize.
 */
let gbrainQueue: Promise<unknown> = Promise.resolve();

async function withGbrainLock<T>(
  fn: () => Promise<T>,
  lockWaitMs: number,
): Promise<T> {
  // D-68: Distinguish lock-wait time from inner execution time. If the queue
  // doesn't drain within lockWaitMs, fail fast so a single hung gbrain spawn
  // doesn't pin every other dashboard memory op for the full execution timeout.
  const lockGate = gbrainQueue;
  const acquired = await Promise.race([
    lockGate.then(() => true, () => true),
    new Promise<false>((resolve) => {
      const t = setTimeout(() => resolve(false), lockWaitMs);
      if (typeof t.unref === "function") t.unref();
    }),
  ]);
  if (!acquired) {
    throw new Error(
      `gbrain mutex wait exceeded ${lockWaitMs}ms; another spawn is holding the PGLite lock`,
    );
  }
  const next = gbrainQueue.then(fn, fn);
  gbrainQueue = next.catch(() => undefined);
  return next;
}

// previously most callers omitted timeoutMs and execFile waited
// forever. The global gbrain mutex serialized all later memory ops behind
// a stuck child. Default to a generous-but-finite 30s; callers needing
// longer can pass a higher value explicitly.
const DEFAULT_GBRAIN_TIMEOUT_MS = 30_000;
const DEFAULT_GBRAIN_LOCK_WAIT_MS = 15_000;

export async function spawnGbrain(
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; lockWaitMs?: number } = {},
): Promise<GbrainResult> {
  return withGbrainLock(async () => {
    try {
      const { stdout, stderr } = await execFileP(env.GBRAIN_BIN, args, {
        maxBuffer: 32 * 1024 * 1024,
        timeout: opts.timeoutMs ?? DEFAULT_GBRAIN_TIMEOUT_MS,
        cwd: opts.cwd,
        env: { ...process.env, PATH: childPathWithBun },
      });
      return { stdout, stderr, code: 0 };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
      };
      return {
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? String(e.message ?? e),
        code: typeof e.code === "number" ? e.code : 1,
      };
    }
  }, opts.lockWaitMs ?? DEFAULT_GBRAIN_LOCK_WAIT_MS);
}

/**
 * BUG_AUDIT #039-#041 (P1): Throwing variant of `spawnGbrain` for
 * write callers that previously ignored non-zero exit codes
 * (`gbrainPut`, `KGStore.add`) and silently lost data when the
 * subprocess errored. Read-side callers should keep using `spawnGbrain`
 * directly so they can decide their own degradation behavior (e.g.
 * cached stats fall back to last good).
 *
 * Throws an Error containing the gbrain stderr when `code !== 0`.
 */
export async function spawnGbrainOrThrow(
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; lockWaitMs?: number } = {},
): Promise<GbrainResult> {
  const r = await spawnGbrain(args, opts);
  if (r.code !== 0) {
    const detail = r.stderr?.trim() || `code=${r.code}`;
    throw new Error(`gbrain ${args[0] ?? ""} failed: ${detail}`);
  }
  return r;
}

/**
 * `gbrain stats` is called from multiple UI surfaces (home KPIs, /api/kg/stats,
 * the chat tools). Spawning a Bun + WASM child process every 4 seconds is
 * pure waste. Cache the parsed result for a short window.
 */
const STATS_CACHE_MS = 10_000;
const STATS_FAILURE_BACKOFF_MS = 30_000;
let statsCache:
  | { ts: number; stats: GbrainStats }
  | undefined;
let statsFailureUntil = 0;

export async function getGbrainStatsCached(): Promise<GbrainStats | null> {
  const now = Date.now();
  if (statsCache && now - statsCache.ts < STATS_CACHE_MS) {
    return statsCache.stats;
  }
  // Back off after a failure so a stuck gbrain (e.g. PGLite lock) doesn't
  // serialize every dashboard request behind a 5s spawn that takes the
  // gbrain mutex. Without this back-off, a 30-min gbrain outage with an
  // empty cache pegs every request.
  if (now < statsFailureUntil) {
    return statsCache?.stats ?? null;
  }
  const r = await spawnGbrain(["stats"], { timeoutMs: 5_000 });
  if (r.code !== 0) {
    statsFailureUntil = now + STATS_FAILURE_BACKOFF_MS;
    return statsCache?.stats ?? null;
  }
  const stats = parseStats(r.stdout);
  statsCache = { ts: now, stats };
  statsFailureUntil = 0;
  return stats;
}

export function invalidateGbrainStatsCache(): void {
  statsCache = undefined;
}

/**
 * Strip thousands-separators and parse to a finite number, defaulting to 0
 * for NaN / Infinity. The previous `Number(m[2])` produced NaN for
 * comma-formatted counts (e.g. "1,200") that any future gbrain pretty-print
 * version might emit. Default-to-0 avoids silent NaN propagation through
 * dashboard KPIs.
 */
function safeStatNumber(s: string): number {
  const n = Number(s.replace(/[,_]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

export function parseStats(stdout: string): GbrainStats {
  const stats: GbrainStats = {
    pages: 0,
    chunks: 0,
    embedded: 0,
    links: 0,
    tags: 0,
    timeline: 0,
    byType: {},
  };
  let inByType = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (/^By type:/i.test(line)) {
      inByType = true;
      continue;
    }
    if (inByType) {
      const m = line.match(/^\s+([A-Za-z0-9_-]+):\s+([\d,_]+)/);
      if (m) stats.byType[m[1]] = safeStatNumber(m[2]);
      continue;
    }
    const m = line.match(/^([A-Za-z]+):\s+([\d,_]+)/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = safeStatNumber(m[2]);
    if (key === "pages") stats.pages = value;
    else if (key === "chunks") stats.chunks = value;
    else if (key === "embedded") stats.embedded = value;
    else if (key === "links") stats.links = value;
    else if (key === "tags") stats.tags = value;
    else if (key === "timeline") stats.timeline = value;
  }
  return stats;
}

export function parseGetPage(stdout: string, slug: string): GbrainPage {
  const trimmed = stdout.replace(/\r\n/g, "\n");
  const fmMatch = trimmed.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!fmMatch) {
    return { slug, frontmatter: {}, markdown: trimmed };
  }
  const yaml = fmMatch[1];
  const frontmatter = parseYamlBlock(yaml);
  const markdown = trimmed.slice(fmMatch[0].length);
  return { slug, frontmatter, markdown };
}

export function parseSearchHits(stdout: string): GbrainHit[] {
  if (/^\s*No results\.?\s*$/i.test(stdout.trim())) return [];
  const hits: GbrainHit[] = [];
  let current: GbrainHit | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = rawLine.match(/^\[(\d+(?:\.\d+)?)\]\s+(\S+)\s*--\s*(.*)$/);
    if (m) {
      if (current) hits.push(current);
      current = {
        score: Number(m[1]),
        slug: m[2],
        snippet: m[3],
      };
      continue;
    }
    if (current && rawLine.trim()) {
      current.snippet += "\n" + rawLine;
    }
  }
  if (current) hits.push(current);
  return hits;
}

export function parseDoctor(stdout: string): GbrainDoctor {
  type Doc = {
    status?: string;
    health_score?: number;
    checks?: Array<{ name?: string; status?: string; message?: string }>;
  };
  const candidates: string[] = [];
  candidates.push(stdout.trim());
  // Scan for the first top-level `{` ... `}` block by tracking brace depth.
  for (let i = 0; i < stdout.length; i += 1) {
    if (stdout[i] !== "{") continue;
    let depth = 0;
    for (let j = i; j < stdout.length; j += 1) {
      if (stdout[j] === "{") depth += 1;
      else if (stdout[j] === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(stdout.slice(i, j + 1));
          break;
        }
      }
    }
    break;
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      const parsed = JSON.parse(c) as Doc;
      if (
        parsed &&
        typeof parsed === "object" &&
        ("status" in parsed || "health_score" in parsed)
      ) {
        const status = (parsed.status as GbrainDoctor["status"]) ?? "unknown";
        return {
          status,
          healthScore: parsed.health_score ?? 0,
          checks: (parsed.checks ?? []).map((c2) => ({
            name: c2.name ?? "",
            status: c2.status ?? "unknown",
            message: c2.message,
          })),
        };
      }
    } catch {
      /* try next candidate */
    }
  }
  return { status: "unknown", healthScore: 0, checks: [] };
}

export interface GbrainPutInput {
  slug: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

/**
 * BUG #16: gbrainPut is called from the JSONL watcher for every new line,
 * which can fire many times per second. Each call spawned its own gbrain
 * subprocess with no limiter, fanning out to dozens of concurrent processes
 * under load. Serialize through a single-slot queue so at most one gbrain
 * subprocess is in flight at a time. Other callers wait their turn.
 */
let gbrainPutQueue: Promise<unknown> = Promise.resolve();

/**
 * Run a single `gbrain put` with content piped via stdin.
 * BUG_AUDIT #036: page content used to be placed in `--content <fullPage>`
 * argv, leaking potentially secret body text to `ps`/`/proc/<pid>/cmdline`.
 * Now we pass `--content -` (stdin sentinel) and pipe the page via stdin.
 */
async function gbrainPutViaStdin(
  slug: string,
  content: string,
  spawnFn: SpawnFn,
  opts: { timeoutMs?: number; cwd?: string } = {},
): Promise<GbrainResult> {
  const args = ["put", slug, "--content", "-"];
  const result = await spawnFn(env.GBRAIN_BIN, args, content, {
    env: { ...process.env, PATH: childPathWithBun },
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? DEFAULT_GBRAIN_TIMEOUT_MS,
  });
  const code = result.code ?? 1;
  if (code !== 0) {
    const detail = result.stderr?.trim() || `code=${code}`;
    throw new Error(`gbrain put failed: ${detail}`);
  }
  return { stdout: result.stdout, stderr: result.stderr, code };
}

export async function gbrainPut(
  input: GbrainPutInput,
  _testOverrides?: GbrainTestOverrides,
): Promise<GbrainResult> {
  const spawnFn = _testOverrides?.spawnWithStdinBody ?? spawnWithStdinBody;
  const content = composeMarkdownPage(input.frontmatter, input.body);
  // BUG_AUDIT #039 (P1): use the throwing variant so non-zero exits propagate
  // as rejections — the watcher's `.catch()` retry path was a no-op before
  // because spawnGbrain swallowed errors into resolved `{code:1}`.
  //
  // BUG_AUDIT #036: content is passed via stdin (not --content <value> in argv)
  // to prevent the page body from leaking through ps/proc.
  const next = gbrainPutQueue.then(
    () => withGbrainLock(() => gbrainPutViaStdin(input.slug, content, spawnFn), DEFAULT_GBRAIN_LOCK_WAIT_MS),
    () => withGbrainLock(() => gbrainPutViaStdin(input.slug, content, spawnFn), DEFAULT_GBRAIN_LOCK_WAIT_MS),
  );
  // Keep the chain alive on rejections too so a single failure doesn't
  // permanently dead-end the queue.
  gbrainPutQueue = next.catch(() => undefined);
  return next;
}

export function composeMarkdownPage(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const yaml = stringifyYamlBlock(frontmatter);
  return `---\n${yaml}---\n\n${body.trimEnd()}\n`;
}

export function slugFromEvent(evt: SessionEvent): string {
  const session = evt.sessionId.slice(0, 12);
  const eventId = evt.id.slice(0, 12);
  return `events/${session}/${eventId}`.replace(/[^A-Za-z0-9/_-]+/g, "-");
}

const SAFE_BARE_VALUE = /^[A-Za-z0-9_./:@+-]+$/;

function stringifyYamlBlock(obj: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) {
        lines.push(`  - ${formatScalar(item)}`);
      }
      continue;
    }
    if (typeof value === "object") {
      lines.push(`${key}: ${JSON.stringify(value)}`);
      continue;
    }
    lines.push(`${key}: ${formatScalar(value)}`);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

function formatScalar(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  const s = String(value);
  if (s === "") return '""';
  if (SAFE_BARE_VALUE.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

function parseYamlBlock(yaml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = yaml.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!m) {
      i++;
      continue;
    }
    const key = m[1];
    const inline = m[2];
    if (inline === "" || inline === undefined) {
      const items: unknown[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        const im = next.match(/^\s+-\s*(.*)$/);
        if (!im) break;
        items.push(parseScalar(im[1]));
        j++;
      }
      out[key] = items;
      i = j;
      continue;
    }
    out[key] = parseScalar(inline);
    i++;
  }
  return out;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "") return "";
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  const quoted = s.match(/^'([\s\S]*)'$/) ?? s.match(/^"([\s\S]*)"$/);
  if (quoted) return quoted[1].replace(/''/g, "'");
  return s;
}
