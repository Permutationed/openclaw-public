import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";

export type HuddleClickMode = "coordinate-first" | "accessibility-first";

const SETTINGS_PATH = join(env.OPENCLAW_DIR, "huddle-click-settings.json");
const MODES = ["coordinate-first", "accessibility-first"] as const;
const DEFAULT_MODE: HuddleClickMode = "coordinate-first";

function normalizeMode(value: unknown): HuddleClickMode | null {
  if (typeof value !== "string") return null;
  return (MODES as readonly string[]).includes(value) ? (value as HuddleClickMode) : null;
}

export function readHuddleClickSettings(): {
  mode: HuddleClickMode;
  defaultMode: HuddleClickMode;
  modes: readonly HuddleClickMode[];
  source: "file" | "default";
  updatedAt?: string;
} {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) as {
      mode?: unknown;
      updatedAt?: unknown;
    };
    const mode = normalizeMode(parsed.mode);
    if (mode) {
      return {
        mode,
        defaultMode: DEFAULT_MODE,
        modes: MODES,
        source: "file",
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
      };
    }
  } catch {
    // Missing/invalid settings fall back to the bridge default.
  }
  return {
    mode: DEFAULT_MODE,
    defaultMode: DEFAULT_MODE,
    modes: MODES,
    source: "default",
  };
}

export function writeHuddleClickSettings(mode: HuddleClickMode): ReturnType<typeof readHuddleClickSettings> {
  if (!normalizeMode(mode)) {
    throw new Error(`unsupported huddle click mode: ${mode}`);
  }
  mkdirSync(env.OPENCLAW_DIR, { recursive: true });
  // E2-24: atomic write via temp + rename so concurrent writers don't
  // interleave bytes and produce invalid JSON (which the loader then
  // silently treats as default, dropping the user's preference).
  const payload = `${JSON.stringify({ mode, updatedAt: new Date().toISOString() }, null, 2)}\n`;
  const tmpPath = `${SETTINGS_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, SETTINGS_PATH);
  } catch (err) {
    // Best-effort cleanup of orphaned tmp file on failure.
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
  return readHuddleClickSettings();
}
