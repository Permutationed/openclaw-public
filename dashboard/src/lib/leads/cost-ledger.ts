import type { LeadsDb } from "./db";

/**
 * previously `Number(env ?? 5)` produced NaN when the env var
 * was malformed (e.g. `LEADS_DAILY_CAP_USD=abc`), and `sum >= NaN` is
 * always false → the spend guard silently disabled. Validate finite +
 * positive; fall back to the safe default when invalid.
 */
const DEFAULT_DAILY_CAP_USD = 5;
function resolveDailyCapUsd(): number {
  const raw = process.env.LEADS_DAILY_CAP_USD;
  if (raw === undefined || raw === "") return DEFAULT_DAILY_CAP_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(
      `[cost-ledger] LEADS_DAILY_CAP_USD=${JSON.stringify(raw)} is invalid; using default $${DEFAULT_DAILY_CAP_USD}`,
    );
    return DEFAULT_DAILY_CAP_USD;
  }
  return n;
}
export const DAILY_CAP_USD = resolveDailyCapUsd();

interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

// Pricing in USD per 1M tokens. Source: Anthropic Bedrock pricing as of 2026-05.
// Both short aliases and full inference-profile IDs are listed because Bedrock
// rejects some short aliases (e.g. Haiku) outright; whichever ID the call uses
// must be present in this map or cost_usd writes 0 and the daily cap can't fire.
//
// Lambda-hosted Qwen models are listed at $0/M because billing is hourly on
// the GPU instance, not per-token. Without an explicit zero entry the
// UNKNOWN_MODEL_FALLBACK below would charge them at Sonnet-class rates and
// trip the Bedrock daily-cap unfairly.
const MODEL_PRICING: Record<string, ModelPricing> = {
  "us.anthropic.claude-haiku-4-5": { inputPerMillion: 1.0, outputPerMillion: 4.0 },
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": { inputPerMillion: 1.0, outputPerMillion: 4.0 },
  "us.anthropic.claude-sonnet-4-6": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  "us.anthropic.claude-opus-4-7": { inputPerMillion: 15.0, outputPerMillion: 75.0 },
  // Lambda-hosted Qwen via env.LAMBDA_MODEL — hourly billing, zero per-token.
  "Qwen/Qwen2.5-72B-Instruct-AWQ": { inputPerMillion: 0, outputPerMillion: 0 },
  "Qwen/Qwen2.5-72B-Instruct": { inputPerMillion: 0, outputPerMillion: 0 },
};

/**
 * an unknown model ID previously returned 0 cost, so a config
 * change to a valid-but-unmapped model silently disabled the cap. Use a
 * conservative non-zero fallback (Sonnet-class pricing) so the cap still
 * fires even when the operator forgets to add a model to MODEL_PRICING,
 * and warn loudly so they notice.
 */
const UNKNOWN_MODEL_FALLBACK: ModelPricing = { inputPerMillion: 3.0, outputPerMillion: 15.0 };
const warnedUnknownModels = new Set<string>();

export function calcCostUsd(modelId: string, inputTokens: number, outputTokens: number): number {
  const p = MODEL_PRICING[modelId];
  if (!p) {
    if (!warnedUnknownModels.has(modelId)) {
      warnedUnknownModels.add(modelId);
      console.warn(
        `[cost-ledger] unknown model id ${JSON.stringify(modelId)} — using Sonnet-class fallback for cap accounting; add it to MODEL_PRICING for accurate spend`,
      );
    }
    return (inputTokens / 1_000_000) * UNKNOWN_MODEL_FALLBACK.inputPerMillion +
      (outputTokens / 1_000_000) * UNKNOWN_MODEL_FALLBACK.outputPerMillion;
  }
  return (inputTokens / 1_000_000) * p.inputPerMillion + (outputTokens / 1_000_000) * p.outputPerMillion;
}

export interface UsageInput {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  surface: string;
}

export function recordBedrockUsage(db: LeadsDb, u: UsageInput): number {
  const cost = calcCostUsd(u.modelId, u.inputTokens, u.outputTokens);
  db.recordCost({
    ts: new Date().toISOString(),
    modelId: u.modelId,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    costUsd: cost,
    surface: u.surface,
  });
  return cost;
}

export function dailyCapExceeded(db: LeadsDb, now: Date = new Date()): boolean {
  // Anchor to local midnight (LEADS_TZ if set) so the cap doesn't wrap mid-business-day.
  const startOfDay = startOfLocalDay(now);
  const sum = db.sumCostSince(startOfDay.toISOString());
  return sum >= DAILY_CAP_USD;
}

/**
 * Returns the Date corresponding to 00:00:00 in the configured timezone
 * for the day containing `now`. Falls back to the runtime's local zone
 * if `LEADS_TZ` is unset or invalid.
 */
export function startOfLocalDay(now: Date): Date {
  const tz = process.env.LEADS_TZ;
  if (tz) {
    try {
      // Use Intl to extract the local-day calendar parts in the given TZ.
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      const parts = fmt.formatToParts(now);
      const get = (t: string) => parts.find((p) => p.type === t)?.value;
      const y = get("year");
      const m = get("month");
      const d = get("day");
      if (y && m && d) {
        // Compute the UTC instant for midnight in `tz` by formatting an
        // anchor and adjusting back through the offset that Intl reports.
        // Simpler: walk back from now in 1-min steps until the calendar
        // day in tz flips. Capped at 26h to tolerate DST fall-back days
        // where 24h * 60 = 1440 minutes can fall short of a single
        // calendar day (clocks rewind, so "yesterday's calendar" can be
        // more than 1440 minutes ago in wall time).
        for (let i = 0; i <= 26 * 60; i += 1) {
          const probe = new Date(now.getTime() - i * 60_000);
          const probeParts = fmt.formatToParts(probe);
          const py = probeParts.find((p) => p.type === "year")?.value;
          const pm = probeParts.find((p) => p.type === "month")?.value;
          const pd = probeParts.find((p) => p.type === "day")?.value;
          if (py !== y || pm !== m || pd !== d) {
            // probe is the last minute of yesterday; one minute later is midnight.
            return new Date(probe.getTime() + 60_000);
          }
        }
      }
    } catch {
      // fall through to local-zone fallback
    }
  }
  // Local zone fallback: use setHours which is DST-correct for "today".
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}
