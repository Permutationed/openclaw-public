/** Read live voice/willow state from the approval-bridge: liveness + active target + today's voice.* audit count + routing rules. */
import { existsSync, statSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { env } from "@/lib/env";
import { listEvents } from "@/server/audit";
import type { HuddleData } from "@/components/voice/HuddleCard";
import type { HuddlePlayback } from "@/components/voice/VoiceClient";
import type { RoutingRule } from "@/components/voice/RoutingRules";

const execFileAsync = promisify(execFile);

const BRIDGE_DATA_DIR = join(env.HOME, ".openclaw", "approval-bridge", "data");
const VOICE_SESSION_FILE = join(BRIDGE_DATA_DIR, "voice-control-session.json");
const ROUTING_RULES_FILE = join(BRIDGE_DATA_DIR, "voice-routing-rules.json");

const BRIDGE_LAUNCHD_LABEL = "ai.openclaw.approval-bridge";
// Used as a "recently touched" file-mtime probe when launchctl confirmation
// isn't available. 5 min is short enough that a dead bridge surfaces quickly,
// while still tolerating brief sleeps. Originally 24h — that was way too long.
const FRESH_WINDOW_MS = 5 * 60_000;
const PROBE_CACHE_TTL_MS = 5_000;

export interface VoiceStatus {
  connected: boolean;
  bridge: string;
}

export interface VoiceState {
  huddles: HuddleData[];
  playback: Record<string, HuddlePlayback>;
  todayCount: number;
  rules: RoutingRule[];
  status: VoiceStatus;
}

/**
 * BUG #46 fix (low): launchctl output parser. Extract the PID via regex
 * and require it to be > 0 instead of brittle substring matches that break
 * if a future macOS version reformats the plist output (and that already
 * misclassified `"PID" = 10` as alive when the daemon was about to relaunch).
 */
export function parseLaunchctlPid(out: string): number | null {
  // Match: `"PID" = 12345;`  (older macOS) or `"PID" = 12345 ;` etc.
  const m = out.match(/"PID"\s*=\s*(\d+)\s*;?/);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/**
 * Liveness probe cache. The previous synchronous launchctl call could block
 * the Node event loop for up to 1.5s on a single page render — and every
 * `/api/voice/state` poll re-paid that cost. Cache the probe result for
 * ~5s and run the launchctl call asynchronously so concurrent dashboard
 * pages share one probe.
 */
let probeCache: { expiresAt: number; result: { alive: boolean; reason: string } } | null = null;
let probeInFlight: Promise<{ alive: boolean; reason: string }> | null = null;

async function bridgeProcessAlive(): Promise<{ alive: boolean; reason: string }> {
  const now = Date.now();
  if (probeCache && probeCache.expiresAt > now) return probeCache.result;
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    try {
      const result = await runProbe();
      probeCache = { expiresAt: Date.now() + PROBE_CACHE_TTL_MS, result };
      return result;
    } finally {
      probeInFlight = null;
    }
  })();
  return probeInFlight;
}

async function runProbe(): Promise<{ alive: boolean; reason: string }> {
  // Probe 1: launchd daemon registered.
  try {
    const { stdout } = await execFileAsync(
      "/bin/launchctl",
      ["list", BRIDGE_LAUNCHD_LABEL],
      { encoding: "utf8", timeout: 1500 },
    );
    const pid = parseLaunchctlPid(stdout);
    if (pid != null) {
      // Confirm the kernel still considers the PID alive — guards against
      // a launchctl race where the printed PID is between exit and respawn.
      try {
        process.kill(pid, 0);
        return { alive: true, reason: `launchd ${BRIDGE_LAUNCHD_LABEL} running (pid=${pid})` };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM") {
          // Process exists but we can't signal it; still alive.
          return { alive: true, reason: `launchd ${BRIDGE_LAUNCHD_LABEL} running (pid=${pid}, EPERM)` };
        }
        // ESRCH or other → fall through; treat as not yet alive.
      }
    }
  } catch {
    // launchctl exits 113 / 3 if label not loaded; fall through to file probe
  }

  // Probe 2: session file touched recently (bridge writes through it on
  // every voice command).
  if (existsSync(VOICE_SESSION_FILE)) {
    try {
      const ts = statSync(VOICE_SESSION_FILE).mtimeMs;
      if (Date.now() - ts < FRESH_WINDOW_MS) {
        return {
          alive: true,
          reason: `voice-control-session touched ${new Date(ts).toISOString()}`,
        };
      }
      return {
        alive: false,
        reason: `voice-control-session stale (${new Date(ts).toISOString()})`,
      };
    } catch {
      /* fall through */
    }
  }

  if (existsSync(BRIDGE_DATA_DIR)) {
    return { alive: false, reason: `${BRIDGE_DATA_DIR} present but no recent session activity` };
  }
  return { alive: false, reason: "approval-bridge data dir not found" };
}

/** Test hook: clear the cached liveness probe. */
export function __resetVoiceProbeCacheForTests(): void {
  probeCache = null;
  probeInFlight = null;
}

interface SerializedRoutingRules {
  rules?: RoutingRule[];
}

function readRoutingRules(): RoutingRule[] {
  if (!existsSync(ROUTING_RULES_FILE)) return [];
  try {
    const raw = readFileSync(ROUTING_RULES_FILE, "utf8");
    const parsed = JSON.parse(raw) as SerializedRoutingRules | RoutingRule[];
    if (Array.isArray(parsed)) return parsed;
    return parsed.rules ?? [];
  } catch {
    return [];
  }
}

interface VoiceSessionFile {
  activeTarget?: {
    id?: string;
    label?: string;
    appName?: string;
    establishedAt?: string;
    expiresAt?: string;
  } | null;
}

function readActiveSession(): VoiceSessionFile["activeTarget"] | null {
  if (!existsSync(VOICE_SESSION_FILE)) return null;
  try {
    const raw = readFileSync(VOICE_SESSION_FILE, "utf8");
    const parsed = JSON.parse(raw) as VoiceSessionFile;
    return parsed.activeTarget ?? null;
  } catch {
    return null;
  }
}

/**
 * BUG_AUDIT #112 (P2): `new Date(active.establishedAt ?? Date.now()).toISOString()`
 * throws RangeError on NaN dates if `establishedAt` is non-numeric/garbage.
 * Validate via Date.parse and fall back to `Date.now()` so a corrupt session
 * file can't crash the voice state render path.
 */
export function safeIsoFromMaybeTimestamp(
  raw: string | number | null | undefined,
  fallbackMs: number,
): string {
  if (raw == null || raw === "") {
    return new Date(fallbackMs).toISOString();
  }
  const ms = typeof raw === "number" ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms)) {
    return new Date(fallbackMs).toISOString();
  }
  return new Date(ms).toISOString();
}

function startOfTodayMs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const VOICE_KIND_PREFIX = "voice.";

export interface ReadVoiceStateOpts {
  /**
   * Override the launchd / fs probe. Tests use this to drive deterministic
   * "connected" + "disconnected" cases without touching launchctl. May be
   * sync or async; both forms are awaited.
   */
  probeAlive?: () =>
    | { alive: boolean; reason: string }
    | Promise<{ alive: boolean; reason: string }>;
  /** Override the audit reader for tests. */
  listAuditEvents?: typeof listEvents;
  /** Override routing-rules reader for tests. */
  readRules?: () => RoutingRule[];
  /** Override active-session reader for tests. */
  readActive?: () => VoiceSessionFile["activeTarget"] | null;
}

export async function readVoiceState(opts: ReadVoiceStateOpts = {}): Promise<VoiceState> {
  const probe = await (opts.probeAlive ?? bridgeProcessAlive)();
  const rules = (opts.readRules ?? readRoutingRules)();
  const active = (opts.readActive ?? readActiveSession)();
  const listed = (opts.listAuditEvents ?? listEvents)({
    since: startOfTodayMs(),
    limit: 500,
  });
  const voiceEvents = listed.filter((e) => e.kind.startsWith(VOICE_KIND_PREFIX));

  // Render huddle.join events as HuddleData rows. willow_cmd events are
  // counted toward todayCount only — they don't render as a huddle.
  const huddles: HuddleData[] = [];
  const playback: Record<string, HuddlePlayback> = {};
  for (const e of voiceEvents) {
    if (e.kind !== "voice.huddle_join") continue;
    const id = String(e.id ?? `${e.ts}`);
    const date = new Date(e.ts).toISOString().slice(0, 10);
    const time = new Date(e.ts).toISOString().slice(11, 16);
    const meta = (e.meta ?? {}) as Record<string, unknown>;
    const speakers = Array.isArray(meta.speakers)
      ? (meta.speakers.filter((s) => typeof s === "string") as string[])
      : [];
    const duration = typeof meta.duration === "string" ? meta.duration : "—";
    const location = typeof meta.location === "string" ? meta.location : "slack";
    huddles.push({
      id,
      title: e.what,
      duration,
      date,
      time,
      location,
      speakers,
    });
    playback[id] = {
      id,
      title: e.what,
      subtitle: `${time} · ${duration} · ${speakers.length} speakers`,
      summary:
        typeof meta.summary === "string"
          ? meta.summary
          : "No transcript summary recorded.",
      position: "00:00",
      duration,
    };
  }

  // Surface the current active control target as a synthetic "in-flight"
  // huddle row so the UI shows something useful even before any joins are
  // logged. Drop expired sessions so a stale voice-control-session.json
  // doesn't keep showing as in-flight forever.
  const expiresAtMs = active?.expiresAt ? Date.parse(active.expiresAt) : NaN;
  const activeIsLive =
    Boolean(active?.id) &&
    (!Number.isFinite(expiresAtMs) || expiresAtMs > Date.now());
  if (active?.id && activeIsLive) {
    const id = `active:${active.id}`;
    // BUG_AUDIT #112: validate establishedAt before formatting; an invalid
    // timestamp used to throw RangeError from .toISOString() and crash the
    // whole voice state read.
    const establishedIso = safeIsoFromMaybeTimestamp(
      active.establishedAt ?? null,
      Date.now(),
    );
    huddles.unshift({
      id,
      title: active.label ?? active.appName ?? active.id,
      duration: "—",
      date: new Date().toISOString().slice(0, 10),
      time: establishedIso.slice(11, 16),
      location: active.appName ?? "voice control",
      speakers: [],
      active: true,
    });
    playback[id] = {
      id,
      title: active.label ?? active.appName ?? active.id,
      subtitle: `voice-control target · expires ${active.expiresAt ?? "?"}`,
      summary: "Active voice-control target. Speak to drive this app.",
      position: "00:00",
      duration: "—",
    };
  }

  return {
    huddles,
    playback,
    todayCount: voiceEvents.length,
    rules,
    status: { connected: probe.alive, bridge: probe.reason },
  };
}
