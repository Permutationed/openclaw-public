import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { codepointLength } from "@/lib/x/codepoint-length";

export interface Rules {
  max_length: number;
  banned_phrases: string[];
  required_disclaimers: string[];
  max_posts_per_day: number;
  max_replies_per_target_per_day: number;
}

const DEFAULTS: Rules = {
  max_length: 280,
  banned_phrases: [],
  required_disclaimers: [],
  max_posts_per_day: 3,
  max_replies_per_target_per_day: 1,
};

function rulesPath(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x", "rules.json");
}

/**
 * previously this blindly merged parsed JSON into defaults.
 * A syntactically valid `rules.json` with `banned_phrases: null` (or any
 * non-array shape) crashed `validate()` when it iterated. Validate every
 * field; for malformed values, log and fall back to the default for
 * that field so X generation/gating doesn't crash.
 */
export async function loadRules(): Promise<Rules> {
  let parsed: Record<string, unknown>;
  try {
    const raw = await fs.readFile(rulesPath(), "utf8");
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn("[x/rules] rules.json is not an object; using defaults");
      return { ...DEFAULTS };
    }
  } catch {
    return { ...DEFAULTS };
  }
  return {
    max_length: pickFiniteNumber(parsed.max_length, DEFAULTS.max_length, "max_length"),
    banned_phrases: pickStringArray(parsed.banned_phrases, DEFAULTS.banned_phrases, "banned_phrases"),
    required_disclaimers: pickStringArray(
      parsed.required_disclaimers,
      DEFAULTS.required_disclaimers,
      "required_disclaimers",
    ),
    max_posts_per_day: pickFiniteNumber(
      parsed.max_posts_per_day,
      DEFAULTS.max_posts_per_day,
      "max_posts_per_day",
    ),
    max_replies_per_target_per_day: pickFiniteNumber(
      parsed.max_replies_per_target_per_day,
      DEFAULTS.max_replies_per_target_per_day,
      "max_replies_per_target_per_day",
    ),
  };
}

function pickFiniteNumber(v: unknown, fallback: number, name: string): number {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (v !== undefined) console.warn(`[x/rules] ${name} invalid; using default ${fallback}`);
  return fallback;
}

function pickStringArray(v: unknown, fallback: string[], name: string): string[] {
  if (Array.isArray(v)) {
    const filtered = v.filter((x): x is string => typeof x === "string");
    if (filtered.length !== v.length) {
      console.warn(
        `[x/rules] ${name} contained ${v.length - filtered.length} non-string entries; ignored`,
      );
    }
    return filtered;
  }
  // warn for ANY non-array shape including `null`.
  // Previously a `null` value silently fell back without telling the
  // operator their config was malformed.
  if (v !== undefined) {
    console.warn(
      `[x/rules] ${name} must be an array of strings (got ${v === null ? "null" : typeof v}); using default`,
    );
  }
  return fallback;
}

export interface ValidationResult {
  valid: boolean;
  issues: string[];
}

/** Code-point length (not UTF-16 code units), so emoji tweets aren't falsely rejected. */
// Re-export from the client-safe helper so existing server callers
// keep working without rewriting imports. Client components MUST
// import from "@/lib/x/codepoint-length" directly — pulling in this
// file drags in node:fs and breaks the client bundle.
export { codepointLength };

export function validate(text: string, rules: Rules): ValidationResult {
  const issues: string[] = [];
  const len = codepointLength(text);
  if (len > rules.max_length) {
    issues.push(`exceeds max_length (${len} > ${rules.max_length})`);
  }
  const lower = text.toLowerCase();
  for (const phrase of rules.banned_phrases) {
    if (!phrase) continue;
    if (lower.includes(phrase.toLowerCase())) {
      issues.push(`contains banned phrase: "${phrase}"`);
    }
  }
  for (const required of rules.required_disclaimers) {
    if (!required) continue;
    if (!lower.includes(required.toLowerCase())) {
      issues.push(`missing required disclaimer: "${required}"`);
    }
  }
  return { valid: issues.length === 0, issues };
}

export function formatRulesForPrompt(rules: Rules): string {
  const lines: string[] = [];
  lines.push(`<constraint>Maximum ${rules.max_length} characters.</constraint>`);
  if (rules.banned_phrases.length > 0) {
    lines.push(
      `<constraint>Never use these phrases: ${rules.banned_phrases
        .map((p) => `"${p}"`)
        .join(", ")}.</constraint>`,
    );
  }
  if (rules.required_disclaimers.length > 0) {
    lines.push(
      `<constraint>Always include: ${rules.required_disclaimers
        .map((p) => `"${p}"`)
        .join(", ")}.</constraint>`,
    );
  }
  return lines.join("\n");
}
