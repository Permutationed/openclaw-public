import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "@/lib/env";

export interface ReconciliationSettings {
  cycleIntervalMinutes: number;
  maxAutoCorrectsPerCycle: number;
  maxAutoCorrectsPerDay: number;
  autoCorrectConfidenceThreshold: number;
  emailDigestMinConfidence: number;
  /**
   * C#18 (CRITICAL): when true, proposals derived from external,
   * user-controlled inputs (Granola transcripts, email bodies) are
   * NOT auto-applied — they require explicit human approval. Default
   * is `true` because the input plane is prompt-injection-exposed
   * and the cost of an auto-applied wrong correction (silent Hyper
   * memory corruption) is much higher than the cost of a manual
   * approval click. Operators who explicitly accept the risk can set
   * this to `false` in `~/.openclaw/dashboard/settings/reconciliation.json`.
   */
  requireHumanApprovalForExternal: boolean;
}

const DEFAULTS: ReconciliationSettings = {
  cycleIntervalMinutes: 15,
  maxAutoCorrectsPerCycle: 10,
  maxAutoCorrectsPerDay: 80,
  autoCorrectConfidenceThreshold: 0.85,
  emailDigestMinConfidence: 0.5,
  requireHumanApprovalForExternal: true,
};

export function defaultSettingsPath(): string {
  return process.env.RECONCILIATION_SETTINGS_PATH
    ?? join(/* turbopackIgnore: true */ env.HOME, ".openclaw", "dashboard", "settings", "reconciliation.json");
}

/**
 * C#20: per-field runtime validation. The settings file is JSON and
 * could contain anything (manual edit, broken merge, partial write).
 * Every numeric field must pass `Number.isFinite`; otherwise we fall
 * back to the per-field default. Without this, a malformed value
 * could produce `NaN` caps that compare as always-false, silently
 * disabling daily/cycle limits.
 *
 * The boolean field is also validated; non-boolean types fall back to
 * the safe default (which for `requireHumanApprovalForExternal` is
 * `true`).
 */
function coerceFiniteNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function coerceBoolean(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/**
 * C#20: per-field range clamps. Without these, a negative
 * `maxAutoCorrectsPerCycle` would reach `eligible.slice(0, -N)` in the
 * daemon and select almost ALL eligible proposals (slice with negative
 * end is "from end"). We pick conservative ranges and clamp on read.
 */
function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  const i = Math.trunc(v);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}
function clampUnit(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

export async function readSettings(filePath?: string): Promise<ReconciliationSettings> {
  const file = filePath ?? defaultSettingsPath();
  let parsed: Partial<ReconciliationSettings> = {};
  try {
    const raw = await readFile(/* turbopackIgnore: true */ file, "utf-8");
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && !Array.isArray(j)) {
      parsed = j as Partial<ReconciliationSettings>;
    }
  } catch {
    return { ...DEFAULTS };
  }
  return {
    // 1 minute … 1 day
    cycleIntervalMinutes: clampInt(parsed.cycleIntervalMinutes, DEFAULTS.cycleIntervalMinutes, 1, 24 * 60),
    // 0 disables; max 1000 is well above any realistic cap
    maxAutoCorrectsPerCycle: clampInt(parsed.maxAutoCorrectsPerCycle, DEFAULTS.maxAutoCorrectsPerCycle, 0, 1000),
    maxAutoCorrectsPerDay: clampInt(parsed.maxAutoCorrectsPerDay, DEFAULTS.maxAutoCorrectsPerDay, 0, 10_000),
    autoCorrectConfidenceThreshold: clampUnit(parsed.autoCorrectConfidenceThreshold, DEFAULTS.autoCorrectConfidenceThreshold),
    emailDigestMinConfidence: clampUnit(parsed.emailDigestMinConfidence, DEFAULTS.emailDigestMinConfidence),
    requireHumanApprovalForExternal: coerceBoolean(parsed.requireHumanApprovalForExternal, DEFAULTS.requireHumanApprovalForExternal),
  };
}

export async function writeSettings(
  partial: Partial<ReconciliationSettings>,
  filePath?: string,
): Promise<void> {
  const file = filePath ?? defaultSettingsPath();
  const current = await readSettings(file);
  const next = { ...current, ...partial };
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await mkdir(dirname(/* turbopackIgnore: true */ file), { recursive: true });
  await writeFile(/* turbopackIgnore: true */ tmp, JSON.stringify(next, null, 2), "utf-8");
  await rename(/* turbopackIgnore: true */ tmp, file);
}
