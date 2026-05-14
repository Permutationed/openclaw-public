import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { currentUid } from "@/lib/utils";
import {
  OPENCLAW_SERVICES,
  SAFE_SERVICE_LABELS,
} from "@/lib/launch-labels";

const execFileP = promisify(execFile);

export interface ServiceInfo {
  label: string;
  pid: number | null;
  rssMB: number | null;
  status: "running" | "loaded-not-running" | "missing";
  lastExitCode?: number;
  plistPath?: string;
  errLogTail?: string;
  safeToDisable: boolean;
}

async function launchctlList(): Promise<
  Map<string, { pid: number | null; lastExit: number }>
> {
  const { stdout } = await execFileP("/bin/launchctl", ["list"], {
    timeout: 4_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const out = new Map<string, { pid: number | null; lastExit: number }>();
  for (const line of stdout.split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const [pidS, exitS, label] = parts;
    out.set(label, {
      pid: pidS === "-" ? null : Number(pidS),
      lastExit: Number(exitS),
    });
  }
  return out;
}

async function pidRssMB(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileP(
      "/bin/ps",
      ["-o", "rss=", "-p", String(pid)],
      { timeout: 2_000 },
    );
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : null;
  } catch {
    return null;
  }
}

async function tailFile(path: string, n = 12): Promise<string | undefined> {
  // Open directly and seek to the tail — avoids the stat-then-open TOCTOU.
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(path, "r");
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    const wanted = Math.min(stat.size, 8 * 1024);
    const buf = Buffer.alloc(wanted);
    await fh.read(buf, 0, wanted, stat.size - wanted);
    const text = buf.toString("utf8");
    const lines = text.split("\n").filter(Boolean);
    // Drop the first split element on a tail-read: it's almost certainly a partial line.
    if (stat.size > wanted && lines.length > 0) {
      lines.shift();
    }
    return lines.slice(-n).join("\n");
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export async function auditOpenclawServices(): Promise<ServiceInfo[]> {
  const list = await launchctlList();
  const home = process.env.HOME || homedir();
  const plistDir = `${home}/Library/LaunchAgents`;
  const logDir = `${home}/.openclaw/logs`;
  return Promise.all(
    OPENCLAW_SERVICES.map(async ({ label, safeToDisable }) => {
      const entry = list.get(label);
      if (!entry) {
        return {
          label,
          pid: null,
          rssMB: null,
          status: "missing" as const,
          safeToDisable,
        };
      }
      const pid = entry.pid;
      const errLogPath = `${logDir}/${label.replace(/^ai\.openclaw\./, "")}.err.log`;
      const [rssMB, errLogTail] = await Promise.all([
        pid ? pidRssMB(pid) : Promise.resolve(null),
        tailFile(errLogPath, 8),
      ]);
      return {
        label,
        pid,
        rssMB,
        status: pid ? ("running" as const) : ("loaded-not-running" as const),
        lastExitCode: entry.lastExit,
        plistPath: `${plistDir}/${label}.plist`,
        errLogTail,
        safeToDisable,
      };
    }),
  );
}

type LaunchOp = "disable" | "enable";

async function runLaunchctl(
  label: string,
  op: LaunchOp,
): Promise<{ ok: boolean; action: string; error?: string }> {
  if (!SAFE_SERVICE_LABELS.has(label)) {
    return {
      ok: false,
      action: "rejected",
      error: `Service '${label}' is not in the allowlist. Permitted: ${[...SAFE_SERVICE_LABELS].join(", ")}.`,
    };
  }
  const uid = currentUid();
  // process.env.HOME can be unset under some launchd contexts; fall back
  // to os.homedir() rather than passing literal "undefined/Library/...".
  const home = process.env.HOME && process.env.HOME.length > 0
    ? process.env.HOME
    : homedir();
  const argv =
    op === "disable"
      ? ["bootout", `gui/${uid}/${label}`]
      : [
          "bootstrap",
          `gui/${uid}`,
          `${home}/Library/LaunchAgents/${label}.plist`,
        ];
  const action = `launchctl ${argv.join(" ")}`;
  try {
    await execFileP("/bin/launchctl", argv, { timeout: 6_000 });
    return { ok: true, action };
  } catch (err) {
    const e = err as Error & { stderr?: string; code?: number };
    // bootout exits 113 ("no such service") when the agent isn't loaded;
    // this is the desired end state for `disable` calls, surface it as
    // success rather than a confusing error.
    if (op === "disable" && (e.code === 113 || /no such/i.test(e.stderr ?? ""))) {
      return { ok: true, action: `${action} (already not loaded)` };
    }
    return { ok: false, action, error: e.stderr?.trim() || e.message };
  }
}

export const disableService = (label: string) => runLaunchctl(label, "disable");
export const enableService = (label: string) => runLaunchctl(label, "enable");
