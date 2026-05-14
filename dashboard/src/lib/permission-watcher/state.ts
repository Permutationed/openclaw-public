import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "@/lib/env";

export type PermissionMode = "off" | "ask" | "auto";
export type AutomationAccess = "unknown" | "granted" | "denied";

export interface AnomalyBrake {
  /** ISO timestamp until which auto-mode is force-disabled. */
  disabledUntil: string | null;
  /** Recent auto-grant timestamps (ms epoch). */
  recentGrants: number[];
}

export interface PermissionState {
  mode: PermissionMode;
  /** Bundle ids whose permission requests are auto-allowed in `auto` mode. */
  allowlist: string[];
  anomalyBrake: AnomalyBrake;
  automationAccess: AutomationAccess;
}

export const DEFAULT_ALLOWLIST = [
  "com.openai.Codex",
  "com.anthropic.claude",
  "com.openai.codex-cli",
  "com.openai.openai-codex",
  "com.lovable.conductor",
];

export const DEFAULT_STATE: PermissionState = {
  mode: "ask",
  allowlist: [...DEFAULT_ALLOWLIST],
  anomalyBrake: { disabledUntil: null, recentGrants: [] },
  automationAccess: "unknown",
};

export const STATE_PATH = join(
  env.HOME,
  ".openclaw",
  "dashboard",
  "permission-state.json",
);

function isMode(v: unknown): v is PermissionMode {
  return v === "off" || v === "ask" || v === "auto";
}
function isAccess(v: unknown): v is AutomationAccess {
  return v === "unknown" || v === "granted" || v === "denied";
}

function normalize(parsed: unknown): PermissionState {
  const obj = (parsed ?? {}) as Record<string, unknown>;
  const mode = isMode(obj.mode) ? obj.mode : DEFAULT_STATE.mode;
  const allowlist = Array.isArray(obj.allowlist)
    ? (obj.allowlist.filter((s) => typeof s === "string") as string[])
    : [...DEFAULT_ALLOWLIST];
  const automationAccess = isAccess(obj.automationAccess)
    ? obj.automationAccess
    : "unknown";
  const brakeRaw = (obj.anomalyBrake ?? {}) as Record<string, unknown>;
  const brake: AnomalyBrake = {
    disabledUntil:
      typeof brakeRaw.disabledUntil === "string" ? brakeRaw.disabledUntil : null,
    recentGrants: Array.isArray(brakeRaw.recentGrants)
      ? (brakeRaw.recentGrants.filter((n) => typeof n === "number") as number[])
      : [],
  };
  return { mode, allowlist, automationAccess, anomalyBrake: brake };
}

export function readState(path = STATE_PATH): PermissionState {
  if (!existsSync(path)) return { ...DEFAULT_STATE, allowlist: [...DEFAULT_ALLOWLIST] };
  try {
    return normalize(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...DEFAULT_STATE, allowlist: [...DEFAULT_ALLOWLIST] };
  }
}

export function writeState(state: PermissionState, path = STATE_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmp, path);
}

/**
 * Effective mode considering the anomaly brake. If brake disabledUntil is in
 * the future, auto degrades to ask.
 */
export function effectiveMode(state: PermissionState, now = Date.now()): PermissionMode {
  if (state.mode !== "auto") return state.mode;
  const until = state.anomalyBrake.disabledUntil
    ? Date.parse(state.anomalyBrake.disabledUntil)
    : 0;
  if (Number.isFinite(until) && until > now) return "ask";
  return "auto";
}

const ANOMALY_WINDOW_MS = 60_000;
const ANOMALY_DISABLE_MS = 60 * 60_000; // 1h
export const ANOMALY_THRESHOLD = 3;

export interface AnomalyCheckResult {
  state: PermissionState;
  tripped: boolean;
}

/**
 * Record an auto-grant and trip the anomaly brake if the recent-grants window
 * exceeds the threshold. Pure helper — caller persists the returned state.
 */
export function recordAutoGrant(
  state: PermissionState,
  now = Date.now(),
  threshold = ANOMALY_THRESHOLD,
): AnomalyCheckResult {
  const cutoff = now - ANOMALY_WINDOW_MS;
  const recent = [...state.anomalyBrake.recentGrants, now].filter(
    (t) => t >= cutoff,
  );
  let tripped = false;
  let disabledUntil = state.anomalyBrake.disabledUntil;
  // `>=` so ANOMALY_THRESHOLD=3 trips at the 3rd grant (the constant name no longer lies).
  if (recent.length >= threshold) {
    tripped = true;
    disabledUntil = new Date(now + ANOMALY_DISABLE_MS).toISOString();
  }
  return {
    state: {
      ...state,
      anomalyBrake: { disabledUntil, recentGrants: recent },
    },
    tripped,
  };
}

/**
 * Whether a request from `bundleId` should be auto-allowed under the current
 * mode + allowlist + brake state.
 */
export function decideAuto(
  state: PermissionState,
  bundleId: string,
  now = Date.now(),
): { allow: boolean; reason: string } {
  const mode = effectiveMode(state, now);
  if (mode !== "auto") return { allow: false, reason: `mode=${mode}` };
  if (!state.allowlist.includes(bundleId)) {
    return { allow: false, reason: `bundleId not in allowlist` };
  }
  return { allow: true, reason: "allowlist match" };
}
