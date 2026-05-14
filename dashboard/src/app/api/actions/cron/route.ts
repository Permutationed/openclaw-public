import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NextResponse } from "next/server";
import { env, getOpenclawToken } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth, withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";

// BUG_AUDIT #006: 16KB cap on the inbound body. Cron POST takes a
// schedule string + a command string — both are tiny; 16KB is more
// than enough headroom for a verbose human-written command.
const MAX_CRON_BODY = 16 * 1024;
export const dynamic = "force-dynamic";

const execFileAsync = promisify(execFile);

interface CliCronJob {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  schedule?: unknown;
  payload?: unknown;
}

interface CronEntry {
  id: string;
  schedule: string;
  command: string;
}

// BUG_AUDIT #061: previously the child inherited the entire server env
// (`{...process.env}`), so the openclaw cron CLI got AWS keys, the
// Telegram bot token, every keychain shim env, etc. Build a minimal
// allowlisted env containing only what the CLI needs to authenticate
// and run.
const CRON_CHILD_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SHELL",
  "TMPDIR",
  // Used by openclaw CLI to find its own state dir / token store.
  "OPENCLAW_DIR",
  "OPENCLAW_HOME",
]);

async function openclawCron<T>(args: string[]): Promise<T> {
  // Pass the token via env, not argv, so same-user processes can't read it via `ps`.
  // BUG_AUDIT #061: NodeJS.ProcessEnv requires NODE_ENV — start from a typed object
  // that includes it so we can add the rest of the allowlist below.
  const childEnv: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV,
  };
  for (const key of Object.keys(process.env)) {
    if (CRON_CHILD_ENV_ALLOWLIST.has(key)) {
      childEnv[key] = process.env[key];
    }
  }
  const token = getOpenclawToken();
  if (token) {
    childEnv.OPENCLAW_TOKEN = token;
  } else {
    delete childEnv.OPENCLAW_TOKEN;
  }
  let stdout = "";
  let stderr = "";
  try {
    const r = await execFileAsync(
      env.OPENCLAW_BIN,
      [
        "cron",
        ...args,
        "--json",
        "--timeout",
        "30000",
      ],
      {
        // D-102: Raise stdout cap from 8MB to 64MB so operators with many
        // cron jobs don't hit "invalid JSON" because we truncated the
        // child's reply mid-stream.
        maxBuffer: 64 * 1024 * 1024,
        timeout: 40_000,
        env: childEnv,
      },
    );
    stdout = r.stdout;
    stderr = r.stderr;
  } catch (err) {
    // Distinguish parent timeout (SIGTERM) from a subprocess exit with bad
    // JSON. Without this the user always saw "openclaw cron returned
    // invalid JSON" even when the real cause was the 40s timeout.
    const e = err as { signal?: string; stdout?: string; stderr?: string; killed?: boolean; message?: string; code?: string };
    if (e.signal === "SIGTERM" || e.killed) {
      throw new Error(
        `openclaw cron timed out (40s) — child did not honor --timeout`,
      );
    }
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error(
        `openclaw cron output exceeded 64MB; consider --filter/--limit to narrow the listing`,
      );
    }
    stdout = e.stdout ?? "";
    stderr = e.stderr ?? e.message ?? "";
  }
  try {
    return JSON.parse(stdout) as T;
  } catch {
    // BUG_AUDIT #062: do not splice the child's stderr into the public
    // error message — child stderr can contain absolute paths, env hints,
    // and stack frames. Log it server-side and surface a stable code.
    if (stderr) console.warn("[cron] child stderr:", stderr);
    throw new Error("openclaw cron returned invalid JSON");
  }
}

function stringFrom(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeCron(job: CliCronJob): CronEntry | null {
  const id = stringFrom(job.id);
  if (!id) return null;

  const schedule =
    typeof job.schedule === "string"
      ? job.schedule
      : job.schedule && typeof job.schedule === "object"
        ? stringFrom((job.schedule as { expr?: unknown }).expr) ||
          stringFrom((job.schedule as { at?: unknown }).at)
        : "";

  const payload = job.payload;
  const command =
    payload && typeof payload === "object"
      ? stringFrom((payload as { message?: unknown }).message) ||
        stringFrom((payload as { systemEvent?: unknown }).systemEvent)
      : "";

  return {
    id,
    schedule,
    command: command || stringFrom(job.description) || stringFrom(job.name),
  };
}

async function listCrons(): Promise<CronEntry[]> {
  const data = await openclawCron<{ jobs?: CliCronJob[] }>(["list", "--all"]);
  return (Array.isArray(data.jobs) ? data.jobs : [])
    .map(normalizeCron)
    .filter((entry): entry is CronEntry => Boolean(entry));
}

async function bootOrJsonError(): Promise<NextResponse | null> {
  try {
    await ensureBooted();
    return null;
  } catch (err) {
    // BUG_AUDIT #062: log details, return generic message to caller.
    console.warn("[cron] boot failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "boot failed" },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  // cron schedule + commands leaked operational details.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const bootError = await bootOrJsonError();
  if (bootError) return bootError;

  try {
    return NextResponse.json({ crons: await listCrons() });
  } catch (err) {
    console.warn("[cron] list failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "cron list failed" },
      { status: 500 },
    );
  }
}

export const POST = withRouteAuth(async (req) => {
  const bootError = await bootOrJsonError();
  if (bootError) return bootError;

  const parsed = await boundedJsonBody<{ op?: unknown; schedule?: unknown; command?: unknown }>(
    req,
    MAX_CRON_BODY,
  );
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;

  if (stringFrom(body.op).trim().toLowerCase() === "list") {
    try {
      return NextResponse.json({ crons: await listCrons() });
    } catch (err) {
      console.warn("[cron] list failed:", (err as Error)?.message ?? err);
      return NextResponse.json(
        { error: "cron list failed" },
        { status: 500 },
      );
    }
  }

  const schedule = stringFrom(body.schedule).trim();
  const command = stringFrom(body.command).trim();
  if (!schedule) {
    return NextResponse.json({ error: "schedule required" }, { status: 400 });
  }
  if (!command) {
    return NextResponse.json({ error: "command required" }, { status: 400 });
  }

  try {
    const created = await openclawCron<CliCronJob | { job?: CliCronJob }>([
      "add",
      "--cron",
      schedule,
      "--message",
      command,
      "--name",
      command.slice(0, 80) || "dashboard cron",
    ]);
    const cron =
      "job" in created && created.job
        ? normalizeCron(created.job)
        : normalizeCron(created as CliCronJob);
    return NextResponse.json({ cron, crons: await listCrons() });
  } catch (err) {
    console.warn("[cron] add failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "cron add failed" },
      { status: 500 },
    );
  }
});

export const DELETE = withRouteAuth(async (req) => {
  const bootError = await bootOrJsonError();
  if (bootError) return bootError;

  const id = new URL(req.url).searchParams.get("id")?.trim();
  if (!id) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }

  try {
    await openclawCron(["rm", id]);
    return NextResponse.json({ ok: true, crons: await listCrons() });
  } catch (err) {
    console.warn("[cron] delete failed:", (err as Error)?.message ?? err);
    return NextResponse.json(
      { error: "cron delete failed" },
      { status: 500 },
    );
  }
});
