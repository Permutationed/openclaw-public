import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { parseFiniteInt } from "@/lib/safe-num";
import { getSecret } from "@/lib/secrets";

// HOME validation: under some launchd contexts `process.env.HOME` is unset
// and Node falls back to passwd. If we end up with a sentinel like
// "/var/empty" or no path at all, every dashboard data file silently
// resolves under that bogus root. Loud warn so the operator can fix the
// launch context before silent data corruption sets in.
const HOME = (() => {
  let h = homedir();
  if (!h) {
    try {
      h = userInfo().homedir;
    } catch {
      h = process.env.HOME ?? "/tmp/openclaw-home";
    }
  }
  if (!h) h = process.env.HOME ?? "/tmp/openclaw-home";
  if (!h || h === "/" || h === "/var/empty" || h === "/dev/null") {
    console.warn(
      `[env] homedir() returned implausible value '${h}'. Set HOME explicitly in the launchd plist; dashboard data files will live at '${h}/.openclaw/...' until you do.`,
    );
  }
  return h;
})();

/** NaN-safe numeric env parser; rejects non-numeric input rather than producing NaN downstream. */
function num(key: string, fallback: number, opts: { min?: number; max?: number } = {}): number {
  return parseFiniteInt(process.env[key], fallback, opts);
}

/**
 * M19 fix: read `models.providers.lambda` from openclaw.json so the example
 * config block is no longer silently ignored. Env vars still win on conflict
 * — this is purely a fallback path for users that configure via the JSON.
 *
 * Sync read at module load: env.ts is itself synchronous and read once per
 * process; consumers expect `env.LAMBDA_BASE_URL` to be a constant string.
 * The `<REDACTED>` literal is rejected so a stale example.json copy doesn't
 * silently authenticate against Lambda with the placeholder.
 */
interface OpenclawConfigShape {
  models?: {
    providers?: {
      lambda?: {
        baseUrl?: string;
        apiKey?: string;
        models?: Array<{ id?: string }>;
      };
    };
  };
}

function readOpenclawJsonLambda(): {
  baseUrl: string | undefined;
  apiKey: string | undefined;
  modelId: string | undefined;
} {
  try {
    const raw = readFileSync(join(HOME, ".openclaw", "openclaw.json"), "utf8");
    const cfg = JSON.parse(raw) as OpenclawConfigShape;
    const lambda = cfg?.models?.providers?.lambda;
    if (!lambda) return { baseUrl: undefined, apiKey: undefined, modelId: undefined };
    const reject = (v: string | undefined): string | undefined => {
      if (!v) return undefined;
      const t = v.trim();
      if (!t) return undefined;
      if (t === "<REDACTED>" || /^<\s*redacted\s*>$/i.test(t)) return undefined;
      return t;
    };
    return {
      baseUrl: reject(lambda.baseUrl),
      apiKey: reject(lambda.apiKey),
      modelId: reject(lambda.models?.[0]?.id),
    };
  } catch {
    return { baseUrl: undefined, apiKey: undefined, modelId: undefined };
  }
}

const OC_LAMBDA = readOpenclawJsonLambda();

/** Resolve OPENCLAW_TOKEN lazily so a keychain-only setup works without a process restart. */
export function getOpenclawToken(): string {
  return getSecret("OPENCLAW_TOKEN", "OPENCLAW_TOKEN") ?? "";
}

/** Resolve LAMBDA_API_KEY lazily; same rationale as `getOpenclawToken`. */
export function getLambdaApiKey(): string {
  // M19 fix: env/keychain wins, openclaw.json is the fallback so a config-only
  // setup works without re-exporting env vars.
  return getSecret("LAMBDA_API_KEY", "LAMBDA_API_KEY") ?? OC_LAMBDA.apiKey ?? "";
}

/** Resolve PERPLEXITY_API_KEY lazily — used by /origami lead-gen agent. */
export function getPerplexityApiKey(): string {
  return getSecret("PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY") ?? "";
}

export const env = {
  PORT: num("PORT", 18790, { min: 1, max: 65535 }),
  BIND: process.env.BIND ?? "127.0.0.1",
  HOME,
  OPENCLAW_DIR: join(HOME, ".openclaw"),
  // OPENCLAW_TOKEN must be supplied via env var or macOS keychain (service
  // openclaw-dashboard, account OPENCLAW_TOKEN). Empty string here makes
  // the missing-credential failure loud at the gateway-call site rather
  // than silently authenticating with a hardcoded shared secret. Callers
  // that need to pick up a freshly-rotated keychain value at request time
  // should use `getOpenclawToken()` instead of `env.OPENCLAW_TOKEN`.
  OPENCLAW_TOKEN: process.env.OPENCLAW_TOKEN ?? "",
  OPENCLAW_GATEWAY_WS:
    process.env.OPENCLAW_GATEWAY_WS ?? "ws://127.0.0.1:18789",
  OPENCLAW_GATEWAY_HTTP:
    process.env.OPENCLAW_GATEWAY_HTTP ?? "http://127.0.0.1:18789",
  SESSIONS_DIR: join(HOME, ".openclaw", "agents", "main", "sessions"),
  WORKSPACE_DIR: join(HOME, ".openclaw", "workspace"),
  MEMORY_DIR: join(HOME, ".openclaw", "workspace", "memory"),
  AUDIT_DB: join(HOME, ".openclaw", "dashboard", "audit.sqlite"),
  QDRANT_URL: process.env.QDRANT_URL ?? "http://127.0.0.1:6333",
  QDRANT_COLLECTION: process.env.QDRANT_COLLECTION ?? "openclaw_actions",
  // Default empty; the OpenAI client refuses to connect with empty baseURL so
  // missing config fails loud. M19 fix: fall back to
  // openclaw.json `models.providers.lambda.baseUrl` when env is empty so the
  // shipped example config block is honored. Env wins on conflict.
  LAMBDA_BASE_URL: process.env.LAMBDA_BASE_URL ?? OC_LAMBDA.baseUrl ?? "",
  // LAMBDA_API_KEY must be supplied via env var or keychain. Same
  // rationale as OPENCLAW_TOKEN — use `getLambdaApiKey()` for lazy
  // keychain resolution at request time. M19 fix: openclaw.json fallback as
  // a third-tier source (after env and keychain).
  LAMBDA_API_KEY: process.env.LAMBDA_API_KEY ?? OC_LAMBDA.apiKey ?? "",
  LAMBDA_MODEL:
    process.env.LAMBDA_MODEL ?? OC_LAMBDA.modelId ?? "Qwen/Qwen2.5-72B-Instruct-AWQ",
  BEDROCK_REGION: process.env.BEDROCK_REGION ?? "us-west-2",
  BEDROCK_INFERENCE_PROFILE_ID:
    process.env.BEDROCK_INFERENCE_PROFILE_ID ??
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  BEDROCK_MAX_OUTPUT_TOKENS: num("BEDROCK_MAX_OUTPUT_TOKENS", 8192, { min: 1, max: 200_000 }),
  BEDROCK_SCREEN_WIDTH: num("BEDROCK_SCREEN_WIDTH", 1920, { min: 320, max: 7680 }),
  BEDROCK_SCREEN_HEIGHT: num("BEDROCK_SCREEN_HEIGHT", 1200, { min: 240, max: 4320 }),
  CODEX_INPUT_X: num("CODEX_INPUT_X", 1120, { min: 0 }),
  CODEX_INPUT_Y: num("CODEX_INPUT_Y", 730, { min: 0 }),
  CLAUDE_BIN: process.env.CLAUDE_BIN ?? "/opt/homebrew/bin/claude",
  PEEKABOO_BIN: process.env.PEEKABOO_BIN ?? "/opt/homebrew/bin/peekaboo",
  OPENCLAW_BIN: process.env.OPENCLAW_BIN ?? "/opt/homebrew/bin/openclaw",
  GBRAIN_BIN: process.env.GBRAIN_BIN ?? `${HOME}/.bun/bin/gbrain`,
  CODEX_BIN: process.env.CODEX_BIN ?? "/opt/homebrew/bin/codex",
  GH_BIN: process.env.GH_BIN ?? "/opt/homebrew/bin/gh",
  RUNS_DIR: join(HOME, "Documents", "openclaw-runs"),
  // Honor process.env override at module load so test suites can point
  // CAMPAIGNS_DIR at a tmpdir before importing this module.
  CAMPAIGNS_DIR: process.env.CAMPAIGNS_DIR ?? join(HOME, "Documents", "openclaw-runs", "campaigns"),
  // Default to OS username so identity stamps aren't inherited from another operator; "" makes missing-id visible.
  USER_ID:
    process.env.USER_ID ?? (() => {
      try {
        return userInfo().username || "";
      } catch {
        return "";
      }
    })(),
  POSTIZ_BASE_URL: process.env.POSTIZ_BASE_URL ?? "http://127.0.0.1:5000",
  // Origami lead-gen page configuration. Tier-5 Perplexity defaults; all
  // env-overridable so we can dial up/down per-run if rate limits move.
  ORIGAMI_DB: join(HOME, ".openclaw", "dashboard", "origami.sqlite"),
  ORIGAMI_DEEP_CONCURRENCY: num("ORIGAMI_DEEP_CONCURRENCY", 30, { min: 1, max: 200 }),
  ORIGAMI_PRO_CONCURRENCY: num("ORIGAMI_PRO_CONCURRENCY", 150, { min: 1, max: 1000 }),
  ORIGAMI_DEFAULT_SHARDS: num("ORIGAMI_DEFAULT_SHARDS", 10, { min: 1, max: 50 }),
  ORIGAMI_DEFAULT_TARGET: num("ORIGAMI_DEFAULT_TARGET", 300, { min: 1, max: 5000 }),
  ORIGAMI_AUDIT_TRUST_THRESHOLD: num("ORIGAMI_AUDIT_TRUST_THRESHOLD", 70, { min: 0, max: 100 }),
} as const;

export type Env = typeof env;
