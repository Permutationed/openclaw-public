import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const KEYCHAIN_SERVICE = "openclaw-dashboard";

const ACCOUNTS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "POSTIZ_API_KEY",
  "OPENCLAW_TOKEN",
  "LAMBDA_API_KEY",
  "APPROVAL_BRIDGE_TOKEN",
  "PERPLEXITY_API_KEY",
] as const;

async function readKeychain(account: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      account,
      "-w",
    ]);
    const value = stdout.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function readKeychainSync(account: string): string | null {
  try {
    const out = execFileSync(
      "/usr/bin/security",
      [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        account,
        "-w",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const trimmed = out.trim();
    return trimmed.length ? trimmed : null;
  } catch {
    return null;
  }
}

let hydrated = false;

export async function hydrateSecrets(): Promise<void> {
  if (hydrated) return;
  for (const account of ACCOUNTS) {
    if (process.env[account]) continue;
    const value = await readKeychain(account);
    if (value) process.env[account] = value;
  }
  // Only flip after the loop succeeds so a throw doesn't permanently disable hydration.
  hydrated = true;
}

// Positive-only cache (caching `null` would block recovery after the user adds the missing entry).
// Env-var precedence trumps the cache so rotations/overrides take effect immediately.
const cache = new Map<string, string>();

export function getSecret(account: string, envVar?: string): string | null {
  // 1. Env wins. If the caller can set an env var, respect it on every
  //    call (no caching) so rotations/overrides take effect immediately.
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  // 2. Cached keychain value (positive-only).
  const cacheKey = account;
  const hit = cache.get(cacheKey);
  if (hit !== undefined) return hit;

  // 3. Slow path: query the keychain.
  const value = readKeychainSync(account);
  if (value) cache.set(cacheKey, value);
  return value;
}

/** Drop a cached secret so a rotation propagates within the same process. */
export function invalidateSecretCache(account: string, _envVar?: string): void {
  cache.delete(account);
}

export function hydrateEnvFromKeychain(): void {
  for (const account of ACCOUNTS) {
    if (process.env[account] && process.env[account]!.length > 0) continue;
    const value = readKeychainSync(account);
    if (value) process.env[account] = value;
  }
}

/**
 * D#4: read a keychain value DIRECTLY, bypassing both env and the
 * positive-result cache. Used by callers that need to detect credential
 * rotation (e.g. Bedrock client cache invalidation) — `getSecret()` and
 * `hydrateEnvFromKeychain()` early-exit when the env is already
 * populated, which means a one-shot env hydrate at boot can pin stale
 * STS credentials forever. This helper always re-reads the keychain.
 */
export function readKeychainDirect(account: string): string | null {
  return readKeychainSync(account);
}
