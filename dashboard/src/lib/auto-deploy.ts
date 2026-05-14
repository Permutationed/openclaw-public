import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { env } from "@/lib/env";

const execFileAsync = promisify(execFile);

export const AUTO_DEPLOY_LABEL = "ai.openclaw.auto-deploy";
export const DASHBOARD_LABEL = "ai.openclaw.dashboard";

export const DEPLOY_STATUS_PATH = join(
  env.OPENCLAW_DIR,
  "dashboard",
  "deploy-status.json",
);

export const DEPLOY_LOG_PATH = join(
  env.OPENCLAW_DIR,
  "logs",
  "auto-deploy.log",
);

export const DEPLOY_DIR = join(env.OPENCLAW_DIR, "deploy", "openclaw");

export const DEPLOY_SCRIPT_PATH = join(
  DEPLOY_DIR,
  "dashboard",
  "scripts",
  "auto-deploy.sh",
);

export const PLIST_DIR = join(env.HOME, "Library", "LaunchAgents");

export type DeployStatusKind = "success" | "failed" | "running" | "unknown";

export type DeployStatus = {
  status: DeployStatusKind;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  step?: string;
  sha?: string;
  branch?: string;
  commitDate?: string;
  commitMessage?: string;
  error?: string;
  packageLockSha?: string;
};

const EMPTY_STATUS: DeployStatus = { status: "unknown" };

export async function readDeployStatus(): Promise<DeployStatus> {
  try {
    const raw = await fs.readFile(DEPLOY_STATUS_PATH, "utf8");
    const parsed = JSON.parse(raw) as DeployStatus;
    if (parsed && typeof parsed === "object") return parsed;
    return EMPTY_STATUS;
  } catch {
    return EMPTY_STATUS;
  }
}

/**
 * BUG_AUDIT #131 — bounded log-tail read.
 *
 * The previous implementation `await fs.readFile(DEPLOY_LOG_PATH, "utf8")`
 * loaded the ENTIRE deploy log into memory just to take the last N lines.
 * Long-running auto-deploy installations easily grow this log to tens of
 * MB, so every status poll burned that many bytes of allocation + utf8
 * decode just to discard most of it.
 *
 * Now we open the file, seek from the end, and read a bounded window
 * (256 bytes per requested line is generous for runner output) before
 * splitting on newlines. The window grows up to a hard 1 MB cap so
 * absurdly wide lines still fit. Falls back to a full read if the file is
 * smaller than the window.
 *
 * Exported for tests.
 */
export const READ_LOG_TAIL_BYTES_PER_LINE = 256;
export const READ_LOG_TAIL_MAX_BYTES = 1 * 1024 * 1024;

export async function readLogTail(maxLines = 20): Promise<string> {
  try {
    const stat = await fs.stat(DEPLOY_LOG_PATH);
    const wanted = Math.min(
      Math.max(maxLines * READ_LOG_TAIL_BYTES_PER_LINE, 4096),
      READ_LOG_TAIL_MAX_BYTES,
    );
    const size = stat.size;
    let raw: string;
    if (size <= wanted) {
      raw = await fs.readFile(DEPLOY_LOG_PATH, "utf8");
    } else {
      const fh = await fs.open(DEPLOY_LOG_PATH, "r");
      try {
        const buf = Buffer.alloc(wanted);
        await fh.read(buf, 0, wanted, size - wanted);
        raw = buf.toString("utf8");
      } finally {
        await fh.close();
      }
    }
    const lines = raw.split("\n");
    return lines.slice(-maxLines).join("\n").trimEnd();
  } catch {
    return "";
  }
}

export type LaunchctlState = {
  installed: boolean;
  paused: boolean;
  plistPresent: boolean;
  raw: string;
  /**
   * BUG_AUDIT #051 — when `launchctl print` fails for a reason OTHER than
   * "service not loaded" (e.g. timeout, permission denied, signal, bad
   * binary), we surface it here so callers can distinguish a legitimately
   * paused service from a probe that didn't run. Empty / undefined means
   * the read either succeeded or detected a clean no-such-service.
   */
  error?: string;
  /**
   * BUG_AUDIT #051 — coarse classification of the failure when `error` is
   * set. Lets the UI pick the right copy ("retry probe" vs "paused").
   */
  errorKind?: "timeout" | "killed" | "permission" | "missing-binary" | "unknown";
};

/**
 * BUG_AUDIT #051 — classify the exception thrown by execFileAsync against
 * launchctl. `launchctl print gui/<uid>/<label>` exits 113 with stderr
 * "Could not find service ..." when the service isn't loaded; everything
 * else (timeout via { timeout: 3000 }, permission errors, missing binary,
 * SIGKILL) is reported as a probe failure rather than a paused service.
 *
 * Exported for tests.
 */
export function classifyLaunchctlError(e: unknown): {
  serviceNotLoaded: boolean;
  errorKind: NonNullable<LaunchctlState["errorKind"]>;
  text: string;
} {
  const err = e as {
    stderr?: string;
    message?: string;
    code?: number | string;
    killed?: boolean;
    signal?: string | null;
    errno?: number;
  };
  const text = (err.stderr || err.message || "").toString();
  const lower = text.toLowerCase();
  // 1. Bun/Node timer fires when timeout: N elapses → killed:true + signal SIGTERM.
  if (err.killed === true || err.signal === "SIGTERM" || err.signal === "SIGKILL") {
    return { serviceNotLoaded: false, errorKind: "timeout", text };
  }
  // 2. Binary not found / not executable.
  if (err.code === "ENOENT" || /no such file or directory/i.test(lower)) {
    return { serviceNotLoaded: false, errorKind: "missing-binary", text };
  }
  // 3. Permission denied.
  if (err.code === "EACCES" || /permission denied|operation not permitted/i.test(lower)) {
    return { serviceNotLoaded: false, errorKind: "permission", text };
  }
  // 4. The legitimate "service not loaded" signal: launchctl exits non-zero
  //    with "Could not find service" or numeric domain status code 113.
  if (
    /could not find service/.test(lower) ||
    /service is not loaded/.test(lower) ||
    err.code === 113
  ) {
    return { serviceNotLoaded: true, errorKind: "unknown", text: text || "(service not loaded)" };
  }
  // 5. Something else (signal we don't recognize, generic non-zero exit).
  if (err.signal) {
    return { serviceNotLoaded: false, errorKind: "killed", text };
  }
  return { serviceNotLoaded: false, errorKind: "unknown", text };
}

export async function readLaunchctlState(
  label: string = AUTO_DEPLOY_LABEL,
): Promise<LaunchctlState> {
  const plistPath = join(PLIST_DIR, `${label}.plist`);
  const plistPresent = await fs.access(plistPath).then(
    () => true,
    () => false,
  );
  try {
    const uid = process.getuid?.() ?? 0;
    const { stdout } = await execFileAsync(
      "/bin/launchctl",
      ["print", `gui/${uid}/${label}`],
      { timeout: 3000, maxBuffer: 1 * 1024 * 1024 },
    );
    return { installed: true, paused: false, plistPresent, raw: stdout };
  } catch (e) {
    const c = classifyLaunchctlError(e);
    if (c.serviceNotLoaded) {
      return {
        installed: false,
        paused: true,
        plistPresent,
        raw: c.text,
      };
    }
    return {
      installed: false,
      paused: false,
      plistPresent,
      raw: c.text,
      error: c.text || `launchctl probe failed (${c.errorKind})`,
      errorKind: c.errorKind,
    };
  }
}

/** Redact KEY=value, KEY: "value", "KEY":"value", and `Bearer <token>` from error strings before surfacing them. */
const SENSITIVE_KEY_NAMES =
  "OPENCLAW_TOKEN|LAMBDA_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|APPROVAL_BRIDGE_TOKEN|TELEGRAM_BOT_TOKEN";

// 1) Quoted JSON / YAML key: "KEY"  :  "value"  (or 'value' or unquoted)
const QUOTED_KEY_VAL_RE = new RegExp(
  String.raw`(["'])(` + SENSITIVE_KEY_NAMES + String.raw`)\1\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s,}\]]+))`,
  "g",
);
// 2) Bare JSON-style key without quotes (rare but allowed by some serializers):
//    KEY: "value" / KEY: 'value' / KEY: bareword
const BARE_COLON_RE = new RegExp(
  String.raw`\b(` + SENSITIVE_KEY_NAMES + String.raw`)\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s,}\]]+))`,
  "g",
);
// 3) Shell-style KEY=value, KEY="value", KEY='value', KEY = value (spaces ok).
const EQUALS_RE = new RegExp(
  String.raw`\b(` + SENSITIVE_KEY_NAMES + String.raw`)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,;]+))`,
  "g",
);
const BEARER_RE = /Bearer\s+([A-Za-z0-9._\-+/=]{8,})/g;

export function sanitizeErrorMessage(input: string): string {
  if (!input) return input;
  let out = input;
  // Order matters: QUOTED ("KEY":"v") must run before BARE so the closing `"` doesn't dangle.
  out = out.replace(QUOTED_KEY_VAL_RE, (_full, _q, key) => `"${key}":"<redacted>"`);
  out = out.replace(BARE_COLON_RE, (_full, key) => `${key}: <redacted>`);
  out = out.replace(EQUALS_RE, (_full, key) => `${key}=<redacted>`);
  out = out.replace(BEARER_RE, "Bearer <redacted>");
  return out;
}

interface ExecError {
  stderr?: string;
  message?: string;
  code?: number | string;
}

/** Common helper: classify launchctl errors so callers can surface friendly status. */
function isNoSuchService(e: ExecError): boolean {
  return (
    e.code === 113 ||
    /no\s+such/i.test(e.stderr ?? "") ||
    /no\s+such/i.test(e.message ?? "")
  );
}

export class AutoDeployError extends Error {
  readonly kind: "no-such-service" | "exec-failed";
  readonly safeMessage: string;
  constructor(kind: "no-such-service" | "exec-failed", safeMessage: string) {
    super(safeMessage);
    this.name = "AutoDeployError";
    this.kind = kind;
    this.safeMessage = safeMessage;
  }
}

export async function kickstartAutoDeploy(): Promise<void> {
  const uid = process.getuid?.();
  if (typeof uid !== "number" || !Number.isInteger(uid) || uid <= 0) {
    throw new AutoDeployError(
      "exec-failed",
      "auto-deploy requires a real launchd user session (process.getuid is unavailable or root)",
    );
  }
  try {
    await execFileAsync(
      "/bin/launchctl",
      ["kickstart", "-k", `gui/${uid}/${AUTO_DEPLOY_LABEL}`],
      { timeout: 5000 },
    );
  } catch (err) {
    const e = err as ExecError;
    throw new AutoDeployError(
      "exec-failed",
      sanitizeErrorMessage(`launchctl kickstart failed: ${e.stderr?.trim() || e.message || "unknown error"}`),
    );
  }
}

/** Tear down the auto-deploy launchd service. Treats "no such service" as success (idempotent). */
export async function bootoutAutoDeploy(): Promise<void> {
  const uid = process.getuid?.() ?? 0;
  try {
    await execFileAsync(
      "/bin/launchctl",
      ["bootout", `gui/${uid}/${AUTO_DEPLOY_LABEL}`],
      { timeout: 5000 },
    );
  } catch (err) {
    const e = err as ExecError;
    if (isNoSuchService(e)) return; // already not loaded
    throw new AutoDeployError(
      "exec-failed",
      sanitizeErrorMessage(`launchctl bootout failed: ${e.stderr?.trim() || e.message || "unknown error"}`),
    );
  }
}

/** Auth-guarded POST handler that runs `op` and JSON-responds; pause/resume routes share this shape. */
export async function autoDeployActionRoute(
  req: Request,
  op: () => Promise<void>,
): Promise<Response> {
  const { requireRouteAuth } = await import("@/lib/route-auth");
  const { NextResponse } = await import("next/server");
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  try {
    await op();
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof AutoDeployError
      ? err.safeMessage
      : sanitizeErrorMessage(String((err as Error)?.message ?? err));
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function bootstrapAutoDeploy(): Promise<void> {
  const current = await readLaunchctlState();
  if (current.installed) return;
  const uid = process.getuid?.() ?? 0;
  const plistPath = join(PLIST_DIR, `${AUTO_DEPLOY_LABEL}.plist`);
  if (!current.plistPresent) {
    throw new AutoDeployError(
      "exec-failed",
      `auto-deploy plist missing at ${plistPath}; run dashboard/scripts/install-auto-deploy.sh first.`,
    );
  }
  try {
    await execFileAsync(
      "/bin/launchctl",
      ["bootstrap", `gui/${uid}`, plistPath],
      { timeout: 5000 },
    );
  } catch (err) {
    const e = err as ExecError;
    throw new AutoDeployError(
      "exec-failed",
      sanitizeErrorMessage(`launchctl bootstrap failed: ${e.stderr?.trim() || e.message || "unknown error"}`),
    );
  }
}
