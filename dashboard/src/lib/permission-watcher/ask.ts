/**
 * Telegram ask flow — used in `ask` mode. Delivers a question to the
 * approval-bridge and waits up to 5 minutes for an ALLOW/DENY reply.
 *
 * The bridge writes ALLOW/DENY into a tiny on-disk inbox we poll. Tests
 * can inject a `waitForReply` that resolves immediately.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { env, getOpenclawToken } from "@/lib/env";

const INBOX_DIR = join(env.HOME, ".openclaw", "dashboard", "permission-asks");

/** BUG-A5-11: filesystem-safe callId allowlist. */
export const SAFE_CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeCallId(callId: string): void {
  if (!SAFE_CALL_ID_RE.test(callId)) {
    throw new Error(`unsafe callId: ${JSON.stringify(callId)}`);
  }
}

export interface AskInput {
  callId: string;
  requestingApp: string;
  permissionTarget: string;
}

export type AskOutcome = "user-allow" | "user-deny" | "timeout-deny";

export interface AskDeps {
  /** Send the question to a notify channel. Default = best-effort POST to /api/notify. */
  notify?: (text: string) => Promise<void>;
  waitForReply?: (callId: string, timeoutMs: number, signal?: AbortSignal) => Promise<AskOutcome>;
  now?: () => number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

async function defaultNotify(text: string): Promise<void> {
  // /api/notify requires `requireRouteAuth`; without an Authorization
  // header this POST silently 401s and the user never gets the ask,
  // causing every macOS permission prompt to time-out-deny after 5 min.
  // D#3: use the lazy `getOpenclawToken()` resolver so a keychain-only
  // setup (env var unset, secret in keychain) actually picks up the
  // token at request time.
  const token = getOpenclawToken();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  try {
    const r = await fetch(`http://127.0.0.1:${env.PORT}/api/notify`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        channel: "telegram",
        text,
      }),
    });
    if (!r.ok) {
      console.warn(
        `[permission-ask] notify POST failed: ${r.status} ${r.statusText}`,
      );
    }
  } catch (err) {
    console.warn(`[permission-ask] notify POST threw: ${(err as Error).message}`);
  }
}

function inboxFile(callId: string): string {
  assertSafeCallId(callId);
  const file = resolve(join(INBOX_DIR, `${callId}.json`));
  const inboxResolved = resolve(INBOX_DIR) + sep;
  if (!file.startsWith(inboxResolved)) {
    throw new Error(`callId resolved outside inbox: ${callId}`);
  }
  return file;
}

/**
 * Wait for a reply file written by the approval-bridge. Uses fs.watch on the
 * inbox dir to wake on the actual rename event instead of a 1Hz polling loop.
 * Falls back to a single existsSync at start so a reply written *before*
 * the watcher attached is still picked up.
 *
 * The previous implementation polled `existsSync + readFileSync` once per
 * second up to 300 iterations — 600 syscalls per ask plus a TOCTOU race
 * between existsSync and readFileSync.
 */
async function defaultWaitForReply(
  callId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AskOutcome> {
  const file = inboxFile(callId);
  const fileName = basename(file);
  mkdirSync(dirname(file), { recursive: true });

  // Fast path: a reply file already exists (bridge replied before we started
  // waiting, or this is a restart of the dashboard).
  const initial = tryConsumeReply(file);
  if (initial !== null) return initial;
  if (signal?.aborted) return "timeout-deny";

  return new Promise<AskOutcome>((resolve) => {
    let settled = false;
    let watcher: FSWatcher | null = null;
    let timer: NodeJS.Timeout | null = null;

    const finalize = (outcome: AskOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (watcher) {
        try { watcher.close(); } catch { /* ignore */ }
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(outcome);
    };

    const onAbort = () => finalize("timeout-deny");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => finalize("timeout-deny"), timeoutMs);

    try {
      watcher = fsWatch(INBOX_DIR, (_event, name) => {
        // `name` may be null on some FS backends; in that case re-check.
        if (name && name !== fileName) return;
        const outcome = tryConsumeReply(file);
        if (outcome !== null) finalize(outcome);
      });
      watcher.on?.("error", () => {
        // If watch errors out (filesystem doesn't support it, etc.) fall back
        // to a slow poll — better degraded service than a hung promise.
        if (settled) return;
        const fallbackTick = setInterval(() => {
          if (settled) { clearInterval(fallbackTick); return; }
          const outcome = tryConsumeReply(file);
          if (outcome !== null) {
            clearInterval(fallbackTick);
            finalize(outcome);
          }
        }, 1_000);
      });
    } catch {
      // Watch can throw synchronously on Linux when the inotify limit is hit
      // or on a missing dir — we just made it, but be defensive.
      const fallbackTick = setInterval(() => {
        if (settled) { clearInterval(fallbackTick); return; }
        const outcome = tryConsumeReply(file);
        if (outcome !== null) {
          clearInterval(fallbackTick);
          finalize(outcome);
        }
      }, 1_000);
    }

    // Re-check once after attaching the watcher to close the race window
    // where the file appears between our initial check and watch().
    const outcome = tryConsumeReply(file);
    if (outcome !== null) finalize(outcome);
  });
}

/** Read+unlink the reply file in one logical step. Returns null if no reply yet. */
function tryConsumeReply(file: string): AskOutcome | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { decision?: string };
    try { unlinkSync(file); } catch { /* ignore */ }
    if (parsed.decision === "allow") return "user-allow";
    if (parsed.decision === "deny") return "user-deny";
    return null;
  } catch {
    try { unlinkSync(file); } catch { /* ignore */ }
    return null;
  }
}

/**
 * Scan the inbox directory for any reply files left behind by a previous
 * dashboard process and report what they decided. Caller may use this on
 * boot to either re-emit the audit decisions or simply purge them so a
 * later start of the same callId doesn't auto-resolve from a stale file.
 */
export interface StaleInboxEntry {
  callId: string;
  decision: "allow" | "deny" | "unknown";
}

export function sweepStaleInbox(): StaleInboxEntry[] {
  if (!existsSync(INBOX_DIR)) return [];
  const out: StaleInboxEntry[] = [];
  for (const name of readdirSync(INBOX_DIR)) {
    if (!name.endsWith(".json")) continue;
    const callId = name.slice(0, -".json".length);
    const file = join(INBOX_DIR, name);
    let decision: "allow" | "deny" | "unknown" = "unknown";
    try {
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw) as { decision?: string };
      if (parsed.decision === "allow" || parsed.decision === "deny") {
        decision = parsed.decision;
      }
    } catch {
      /* leave decision = unknown */
    }
    out.push({ callId, decision });
  }
  return out;
}

/**
 * Test / approval-bridge helper — write the user's decision into the inbox.
 */
export function postPermissionDecision(callId: string, decision: "allow" | "deny"): void {
  const file = inboxFile(callId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ decision, at: new Date().toISOString() }), "utf8");
}

export async function askUser(
  input: AskInput,
  deps: AskDeps = {},
): Promise<AskOutcome> {
  const notify = deps.notify ?? defaultNotify;
  const waitForReply = deps.waitForReply ?? defaultWaitForReply;
  const text = `🔐 Permission ask: ${input.requestingApp} wants ${input.permissionTarget}.\nReply ALLOW ${input.callId} or DENY ${input.callId} within 5 min.`;
  await notify(text);
  return waitForReply(input.callId, DEFAULT_TIMEOUT_MS, deps.signal);
}
