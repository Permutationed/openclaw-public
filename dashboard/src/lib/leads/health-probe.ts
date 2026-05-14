import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Read-only probe: enumerate Outlook account classes AND verify at least
// one account is enabled (i.e., able to send). The previous probe only
// checked that Outlook responded to AppleScript — Outlook in offline-only
// mode or with all accounts disabled still passed the probe and then
// silently failed every send. Verifying enabled-status keeps the probe
// read-only (no draft creation, which the test suite forbids — see
// __tests__/health-probe.test.ts) while catching the disabled-accounts case.
const PROBE_SCRIPT = `tell application "Microsoft Outlook"
  try
    set accountsList to (exchange accounts as list) & (imap accounts as list) & (pop accounts as list)
    set n to (count of accountsList)
    if n = 0 then
      return "FAIL no accounts configured"
    end if
    -- Count accounts where "enabled" is true. Different builds vary on
    -- this property name; tolerate the missing-property case as if the
    -- account were enabled (preserves backward compatibility with builds
    -- that don't expose the flag).
    set enabledCount to 0
    repeat with acct in accountsList
      try
        if (enabled of acct) is true then
          set enabledCount to enabledCount + 1
        end if
      on error
        -- property absent — assume enabled.
        set enabledCount to enabledCount + 1
      end try
    end repeat
    if enabledCount = 0 then
      return "FAIL all " & n & " account(s) disabled"
    end if
    return "OK_CLASSIC"
  on error e
    return "FAIL " & e
  end try
end tell`;

export interface ProbeResult {
  ok: boolean;
  reason?: string;
}

export function parseProbeOutput(stdout: string): ProbeResult {
  const trimmed = stdout.trim();
  if (trimmed === "OK_CLASSIC") return { ok: true };
  if (trimmed.startsWith("FAIL")) return { ok: false, reason: trimmed };
  return { ok: false, reason: `unexpected probe output: ${trimmed}` };
}

export async function probeOutlookClassic(timeoutMs = 5000): Promise<ProbeResult> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", PROBE_SCRIPT], { timeout: timeoutMs });
    return parseProbeOutput(stdout);
  } catch (err) {
    return { ok: false, reason: `osascript spawn failed: ${(err as Error).message}` };
  }
}
