import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ClickButton = "Allow" | "Don't Allow" | "OK";

export interface ClickerDeps {
  exec?: (script: string) => Promise<{ stdout: string; stderr: string }>;
}

function buildScript(processName: string, button: ClickButton): string {
  // 200ms delay before + after; click button "Allow" of window 1.
  const safeProc = processName.replace(/"/g, '\\"');
  const safeBtn = button.replace(/"/g, '\\"');
  return `delay 0.2
tell application "System Events"
  tell process "${safeProc}"
    try
      click button "${safeBtn}" of window 1
    on error errMsg
      return "click failed: " & errMsg
    end try
  end tell
end tell
delay 0.2
return "ok"`;
}

const DEFAULT_EXEC = async (script: string): Promise<{ stdout: string; stderr: string }> => {
  const { stdout, stderr } = await execFileAsync(
    "/usr/bin/osascript",
    ["-e", script],
    { timeout: 4000, maxBuffer: 1 << 20 },
  );
  return { stdout, stderr };
};

export interface ClickResult {
  ok: boolean;
  detail: string;
}

export async function clickButton(
  processName: string,
  button: ClickButton,
  deps: ClickerDeps = {},
): Promise<ClickResult> {
  const exec = deps.exec ?? DEFAULT_EXEC;
  try {
    const { stdout } = await exec(buildScript(processName, button));
    const out = stdout.trim();
    if (out === "ok") return { ok: true, detail: out };
    return { ok: false, detail: out || "unknown error" };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}
