import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DetectedDialog {
  requestingApp: string;
  requestingBundleId: string;
  permissionTarget: string;
  dialogProcessName: string;
  rawTitle: string;
  detectedAt: string;
}

const DIALOG_PROCESS_NAMES = ["tccd", "UserNotificationCenter", "CoreServicesUIAgent"];

/**
 * Match titles indicating a permission grant dialog. We're intentionally
 * loose here — false positives just trigger a re-check in ask/auto modes.
 */
const TITLE_PATTERNS = [
  /would like to access/i,
  /wants to access/i,
  /would like to control/i,
  /wants to control/i,
  /requested permission/i,
  /requesting permission/i,
  /accessibility/i, // for AX dialogs
];

export interface DetectorDeps {
  /** Override for tests — return shell stdout for the windowscan command. */
  scan?: () => Promise<string>;
  now?: () => Date;
}

const SCAN_SCRIPT = `osascript -e 'tell application "System Events"
  set out to ""
  repeat with p in (every process whose visible is true)
    try
      set procName to name of p
      repeat with w in (every window of p)
        set t to name of w
        if t is not missing value and t is not "" then
          set out to out & procName & " | " & t & "\\n"
        end if
      end repeat
    end try
  end repeat
  return out
end tell'`;

const DEFAULT_SCAN = async (): Promise<string> => {
  const { stdout } = await execFileAsync("/bin/sh", ["-c", SCAN_SCRIPT], {
    timeout: 4000,
    maxBuffer: 1 << 20,
  });
  return stdout;
};

export function parseScan(stdout: string, now: Date = new Date()): DetectedDialog | null {
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf("|");
    if (idx <= 0) continue;
    const procName = line.slice(0, idx).trim();
    const title = line.slice(idx + 1).trim();
    if (!title) continue;
    const matchedDialog = DIALOG_PROCESS_NAMES.includes(procName)
      ? procName
      : TITLE_PATTERNS.some((re) => re.test(title))
        ? procName
        : null;
    if (!matchedDialog) continue;
    if (!TITLE_PATTERNS.some((re) => re.test(title))) continue;
    const requestingApp = extractRequestingApp(title);
    return {
      requestingApp,
      requestingBundleId: bundleIdFor(requestingApp),
      permissionTarget: extractPermissionTarget(title),
      dialogProcessName: procName,
      rawTitle: title,
      detectedAt: now.toISOString(),
    };
  }
  return null;
}

function extractRequestingApp(title: string): string {
  // Patterns: "Codex would like to access System Events" → "Codex"
  //           "\"Claude\" wants to access ..." → "Claude"
  const quoted = title.match(/^"([^"]+)"/);
  if (quoted) return quoted[1];
  const m = title.match(/^([\w\d.\-_ ]+?)(?: would| wants| requested| requesting)/i);
  return m ? m[1].trim() : title.split(" ")[0];
}

function extractPermissionTarget(title: string): string {
  const m = title.match(/(?:access|control)\s+(.+?)\.?$/i);
  return m ? m[1].trim() : "unknown";
}

const APP_NAME_TO_BUNDLE: Record<string, string> = {
  Codex: "com.openai.Codex",
  Claude: "com.anthropic.claude",
  "codex-cli": "com.openai.codex-cli",
  Conductor: "com.lovable.conductor",
};

function bundleIdFor(appName: string): string {
  return APP_NAME_TO_BUNDLE[appName] ?? `unknown.${appName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export async function detectOnce(deps: DetectorDeps = {}): Promise<DetectedDialog | null> {
  const scan = deps.scan ?? DEFAULT_SCAN;
  const now = (deps.now ?? (() => new Date()))();
  try {
    const stdout = await scan();
    return parseScan(stdout, now);
  } catch {
    return null;
  }
}
