import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withFileLock, atomicWriteJson } from "@/lib/file-lock";
import {
  type AutoWithdrawRules,
  type SweepFrequencyHours,
  type ValidationError,
  DEFAULT_RULES,
} from "./auto-withdraw-rules.types";

export {
  type AutoWithdrawRules,
  type SweepFrequencyHours,
  type ValidationError,
  DEFAULT_RULES,
};

/**
 * A discriminated union describing a single withdraw safety rule.
 *
 * BUG_AUDIT #030: fields like `lastActivityAt` and `viewedYouAt` are never
 * populated by the acceptance state writers, so evaluating them fall-opens
 * (allow withdraw) when they're absent. `evaluateRule` flips this to
 * fail-closed: if the safety signal is absent we DENY the withdraw rather
 * than silently skipping the safety check.
 */
export type WithdrawRuleConfig =
  | {
      kind: "requireNoProfileActivityDays";
      /** Minimum days of inactivity required before withdrawal is allowed. */
      value: number;
      /** Set to false to disable the rule entirely (default: enabled). */
      enabled?: boolean;
    }
  | {
      kind: "requireNoProfileViewedYou";
      /** Set to false to disable the rule entirely (default: enabled). */
      enabled?: boolean;
    };

/**
 * A minimal acceptance row shape used by `evaluateRule`.
 * The full `AcceptanceState["perTarget"][string]` satisfies this type, but
 * keeping it local avoids circular imports.
 */
export interface WithdrawRuleRow {
  /** ISO timestamp populated by the profile scraper (extension point). */
  lastActivityAt?: string;
  /** ISO timestamp populated when the target has viewed the operator's profile. */
  viewedYouAt?: string;
  [k: string]: unknown;
}

/**
 * Evaluate a single withdraw safety rule against an acceptance row.
 *
 * Returns `"allow"` if the row passes the safety check (withdraw is permitted)
 * or `"deny"` if the check blocks the withdraw.
 *
 * Fail-closed semantics (BUG_AUDIT #030): when the row is missing the field
 * required for the safety check (because the scraper hasn't populated it yet),
 * we return `"deny"` rather than silently no-op-ing the rule. This ensures
 * enabling a rule actually has a safety effect even before the scraper is wired.
 *
 * Callers that want to preserve the old "no-signal = safe" behaviour should
 * disable the rule by setting `enabled: false` in the config.
 */
export function evaluateRule(rule: WithdrawRuleConfig, row: WithdrawRuleRow): "allow" | "deny" {
  if (rule.enabled === false) return "allow";

  if (rule.kind === "requireNoProfileActivityDays") {
    const threshold = rule.value;
    if (threshold <= 0) return "allow";
    const lastActivityIso = row.lastActivityAt;
    // Fail-closed: signal absent → deny (we can't verify inactivity).
    if (!lastActivityIso || typeof lastActivityIso !== "string") return "deny";
    const lastActivityMs = Date.parse(lastActivityIso);
    if (!Number.isFinite(lastActivityMs)) return "deny";
    const sinceActivityDays = Math.floor((Date.now() - lastActivityMs) / 86400000);
    return sinceActivityDays >= threshold ? "allow" : "deny";
  }

  if (rule.kind === "requireNoProfileViewedYou") {
    const viewedYouAt = row.viewedYouAt;
    // Fail-closed: signal absent → deny (we can't verify they haven't viewed you).
    if (!viewedYouAt || typeof viewedYouAt !== "string") return "deny";
    // Signal present and set → they viewed you → deny withdraw.
    return "deny";
  }

  // Unknown rule kind — fail-closed.
  return "deny";
}

const ALLOWED_FREQ: ReadonlyArray<SweepFrequencyHours> = [6, 12, 24];

/** Read process.env.HOME at call time so tests can override the location. */
function rulesPath(): string {
  const home = process.env.HOME ?? env.HOME;
  return join(
    home,
    ".openclaw",
    "dashboard",
    "linkedin",
    "auto-withdraw-rules.json",
  );
}

/**
 * Validate user-supplied rules. Returns a list of issues so the route can
 * report all problems at once instead of bailing on the first one.
 */
export function validateRules(input: unknown): {
  ok: boolean;
  errors: ValidationError[];
  rules?: AutoWithdrawRules;
} {
  const errors: ValidationError[] = [];
  if (!input || typeof input !== "object") {
    return {
      ok: false,
      errors: [{ field: "enabled", message: "body must be a JSON object" }],
    };
  }
  const r = input as Partial<AutoWithdrawRules>;
  if (typeof r.enabled !== "boolean") {
    errors.push({ field: "enabled", message: "must be boolean" });
  }
  const pending = Number(r.pendingDaysThreshold);
  if (!Number.isFinite(pending) || pending < 1 || pending > 365) {
    errors.push({
      field: "pendingDaysThreshold",
      message: "must be an integer in [1, 365]",
    });
  }
  const noActivity = Number(r.requireNoProfileActivityDays);
  if (!Number.isFinite(noActivity) || noActivity < 0 || noActivity > 365) {
    errors.push({
      field: "requireNoProfileActivityDays",
      message: "must be an integer in [0, 365]",
    });
  }
  if (typeof r.requireNoProfileViewedYou !== "boolean") {
    errors.push({
      field: "requireNoProfileViewedYou",
      message: "must be boolean",
    });
  }
  const freq = Number(r.sweepFrequencyHours) as SweepFrequencyHours;
  if (!ALLOWED_FREQ.includes(freq)) {
    errors.push({
      field: "sweepFrequencyHours",
      message: `must be one of ${ALLOWED_FREQ.join(", ")}`,
    });
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    rules: {
      enabled: r.enabled as boolean,
      pendingDaysThreshold: Math.round(pending),
      requireNoProfileActivityDays: Math.round(noActivity),
      requireNoProfileViewedYou: r.requireNoProfileViewedYou as boolean,
      sweepFrequencyHours: freq,
      updatedAt: new Date().toISOString(),
    },
  };
}

/** Read rules from disk, falling back to DEFAULT_RULES if missing or malformed. */
export async function readRules(): Promise<AutoWithdrawRules> {
  try {
    const raw = await fs.readFile(rulesPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<AutoWithdrawRules>;
    const validation = validateRules(parsed);
    if (validation.ok && validation.rules) {
      // Preserve persisted updatedAt over the validateRules() now stamp.
      return {
        ...validation.rules,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : validation.rules.updatedAt,
      };
    }
    return DEFAULT_RULES;
  } catch {
    return DEFAULT_RULES;
  }
}

/** Persist rules atomically under a file lock. Validates first; throws on bad input. */
export async function writeRules(input: unknown): Promise<AutoWithdrawRules> {
  const validation = validateRules(input);
  if (!validation.ok || !validation.rules) {
    const issues = validation.errors
      .map((e) => `${e.field}: ${e.message}`)
      .join("; ");
    throw new Error(`invalid auto-withdraw rules: ${issues}`);
  }
  const path = rulesPath();
  await fs.mkdir(join(path, ".."), { recursive: true });
  await withFileLock(path, () => atomicWriteJson(path, validation.rules!));
  return validation.rules;
}
