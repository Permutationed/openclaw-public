import { NextResponse } from "next/server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  tickJanitor,
  startJanitor,
  stopJanitor,
  getJanitorStatus,
  type JanitorConfig,
} from "@/lib/app-janitor";
import { ensureBooted } from "@/server/boot";
import { requireAuth } from "@/lib/request-auth";

export const runtime = "nodejs";

const execFileP = promisify(execFile);

interface JanitorRequestBody {
  action?: "tick" | "start" | "stop" | "status";
  essential?: unknown;
  idleMinutes?: unknown;
  tickIntervalMinutes?: unknown;
}

// BUG_AUDIT #059: validate the essential list at the route boundary so a
// malicious body can't inflate the janitor config with thousands of bogus
// entries (each a long string), draining memory and slowing every tick.
const MAX_ESSENTIAL_COUNT = 256;
const MAX_ESSENTIAL_LEN = 256;

function partialConfigFromBody(body: JanitorRequestBody): Partial<JanitorConfig> {
  // Pass raw values through; the lib clamps and validates uniformly. This is the
  // single source of truth so chat-tool, HTTP, and boot all enforce the same
  // floors/ceilings.
  const cfg: Partial<JanitorConfig> = {};
  if (Array.isArray(body.essential)) {
    const sane = body.essential
      .filter((e): e is string => typeof e === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= MAX_ESSENTIAL_LEN)
      .slice(0, MAX_ESSENTIAL_COUNT);
    cfg.essential = sane as JanitorConfig["essential"];
  }
  if (body.idleMinutes !== undefined) {
    const n = Number(body.idleMinutes);
    if (Number.isFinite(n) && n > 0) cfg.idleThresholdMs = n * 60_000;
  }
  if (body.tickIntervalMinutes !== undefined) {
    const n = Number(body.tickIntervalMinutes);
    if (Number.isFinite(n) && n > 0) cfg.tickIntervalMs = n * 60_000;
  }
  return cfg;
}

async function listRunningApps(): Promise<Array<{ pid: number; name: string; command: string }>> {
  const { stdout } = await execFileP("/bin/ps", ["-axo", "pid=,comm="], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10_000,
  });
  return stdout
    .split(/\r?\n/)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) return null;
      const command = m[2].trim();
      return {
        pid: Number(m[1]),
        name: command.split("/").pop() || command,
        command,
      };
    })
    .filter((app): app is { pid: number; name: string; command: string } => app !== null)
    .slice(0, 100);
}

export async function POST(req: Request) {
  const authErr = requireAuth(req);
  if (authErr) return authErr;
  try {
    await ensureBooted();
  } catch (err) {
    // BUG_AUDIT #060: do not return the raw error message — internal
    // failure causes (paths, stack frames) belong in the log.
    console.warn("[app-janitor] failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "app-janitor request failed" },
      { status: 500 },
    );
  }

  let body: JanitorRequestBody;
  try {
    body = (await req.json()) as JanitorRequestBody;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const action = body.action ?? "status";
  const cfg = partialConfigFromBody(body);

  try {
    switch (action) {
      case "tick": {
        const report = await tickJanitor(cfg);
        return NextResponse.json({ ok: true, report });
      }
      case "start": {
        startJanitor(cfg);
        return NextResponse.json({ ok: true, status: getJanitorStatus() });
      }
      case "stop": {
        stopJanitor();
        return NextResponse.json({ ok: true, status: getJanitorStatus() });
      }
      case "status": {
        return NextResponse.json({ ok: true, status: getJanitorStatus() });
      }
      default: {
        return NextResponse.json(
          { error: `unknown action: ${action}` },
          { status: 400 },
        );
      }
    }
  } catch (err) {
    // BUG_AUDIT #060: do not return the raw error message — internal
    // failure causes (paths, stack frames) belong in the log.
    console.warn("[app-janitor] failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "app-janitor request failed" },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  const authErr = requireAuth(req);
  if (authErr) return authErr;
  try {
    await ensureBooted();
  } catch (err) {
    // BUG_AUDIT #060: do not return the raw error message — internal
    // failure causes (paths, stack frames) belong in the log.
    console.warn("[app-janitor] failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "app-janitor request failed" },
      { status: 500 },
    );
  }
  const url = new URL(req.url);
  if (url.searchParams.get("action") === "list") {
    // BUG_AUDIT #060 (rescue follow-up): listRunningApps() shells out and
    // can throw on transient peekaboo / launchctl / OS errors. Wrap in
    // the same generic-error catch as the boot path so we never echo raw
    // internal messages.
    try {
      return NextResponse.json({
        ok: true,
        status: getJanitorStatus(),
        apps: await listRunningApps(),
      });
    } catch (err) {
      console.warn("[app-janitor] list failed:", (err as Error)?.message ?? err);
      return NextResponse.json(
        { error: "app-janitor list failed" },
        { status: 500 },
      );
    }
  }
  return NextResponse.json({ ok: true, status: getJanitorStatus() });
}
