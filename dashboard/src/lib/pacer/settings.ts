import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { atomicWriteJson, withFileLock } from "@/lib/file-lock";

export type ChannelKey = "email" | "linkedin" | "x";

export const VALID_CHANNELS: ChannelKey[] = ["email", "linkedin", "x"];

export type OutboundSource =
  | { kind: "csv"; lastImportPath?: string }
  | { kind: "leads"; minConfidence: number; categories?: string[] }
  | { kind: "ai-prompt"; prompt: string; refresh: "manual" | "daily"; lastRefreshAt?: string }
  | {
      kind: "email-campaign";
      slug: string;
      template: string;
      lastResearchAt?: string;
      lastStoppedReason?: "completed" | "cooldown" | "cap_reached" | "error_budget";
    };

export interface PacerConfig {
  enabled: boolean;
  burstTotal: number;
  burstWindowMinutes: number;
  quietHoursLocal?: string;
  jitterMinutes?: number;
  source: OutboundSource;
}

export const DEFAULT_PACER: PacerConfig = {
  enabled: false,
  burstTotal: 3,
  burstWindowMinutes: 30,
  quietHoursLocal: "22-7",
  source: { kind: "csv" },
};

function pacerDir(channel: ChannelKey): string {
  const home = process.env.HOME || homedir();
  const dir = join(home, ".openclaw", "dashboard", "channels", channel);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function pacerPath(channel: ChannelKey): string {
  return join(pacerDir(channel), "pacer.json");
}

export function readPacer(channel: ChannelKey): PacerConfig {
  const path = pacerPath(channel);
  if (!existsSync(path)) return { ...DEFAULT_PACER };
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<PacerConfig> & { source?: OutboundSource };
    return normalize(parsed);
  } catch {
    return { ...DEFAULT_PACER };
  }
}

export async function writePacer(
  channel: ChannelKey,
  next: PacerConfig,
): Promise<PacerConfig> {
  const path = pacerPath(channel);
  const merged = normalize(next);
  await withFileLock(path, () => atomicWriteJson(path, merged));
  return merged;
}

export async function patchPacer(
  channel: ChannelKey,
  patch: Partial<PacerConfig>,
): Promise<PacerConfig> {
  const path = pacerPath(channel);
  return await withFileLock(path, async () => {
    const current = readPacer(channel);
    const next = normalize({ ...current, ...patch });
    await atomicWriteJson(path, next);
    return next;
  });
}

function normalize(input: Partial<PacerConfig>): PacerConfig {
  const burstTotal = clampInt(input.burstTotal, 1, 1000, DEFAULT_PACER.burstTotal);
  const burstWindowMinutes = clampInt(
    input.burstWindowMinutes,
    1,
    60 * 24 * 7,
    DEFAULT_PACER.burstWindowMinutes,
  );
  const out: PacerConfig = {
    enabled: !!input.enabled,
    burstTotal,
    burstWindowMinutes,
    quietHoursLocal: input.quietHoursLocal || DEFAULT_PACER.quietHoursLocal,
    source: normalizeSource(input.source),
  };
  if (typeof input.jitterMinutes === "number" && input.jitterMinutes >= 0) {
    out.jitterMinutes = input.jitterMinutes;
  }
  return out;
}

function normalizeSource(s: OutboundSource | undefined): OutboundSource {
  if (!s || typeof s !== "object") return { kind: "csv" };
  if (s.kind === "leads") {
    const minConfidence =
      typeof s.minConfidence === "number" && s.minConfidence >= 0 && s.minConfidence <= 1
        ? s.minConfidence
        : 0.7;
    const cats = Array.isArray(s.categories)
      ? s.categories.map((c) => String(c)).filter(Boolean)
      : [];
    return cats.length
      ? { kind: "leads", minConfidence, categories: cats }
      : { kind: "leads", minConfidence };
  }
  if (s.kind === "ai-prompt") {
    const base = {
      kind: "ai-prompt" as const,
      prompt: String(s.prompt ?? ""),
      refresh: (s.refresh === "daily" ? "daily" : "manual") as "daily" | "manual",
    };
    return s.lastRefreshAt ? { ...base, lastRefreshAt: String(s.lastRefreshAt) } : base;
  }
  if (s.kind === "email-campaign") {
    const slug = slugify(String(s.slug ?? "")) || "default";
    const out: OutboundSource = {
      kind: "email-campaign",
      slug,
      template: String(s.template ?? ""),
    };
    if (s.lastResearchAt) out.lastResearchAt = String(s.lastResearchAt);
    if (s.lastStoppedReason) {
      const allowed = new Set(["completed", "cooldown", "cap_reached", "error_budget"]);
      if (allowed.has(String(s.lastStoppedReason))) {
        out.lastStoppedReason = s.lastStoppedReason as typeof out.lastStoppedReason;
      }
    }
    return out;
  }
  return s.lastImportPath
    ? { kind: "csv", lastImportPath: String(s.lastImportPath) }
    : { kind: "csv" };
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
