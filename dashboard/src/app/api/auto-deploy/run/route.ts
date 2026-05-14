import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { NextResponse } from "next/server";
import { DEPLOY_LOG_PATH, DEPLOY_SCRIPT_PATH } from "@/lib/auto-deploy";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRouteAuth(async () => {
  try {
    await fs.access(DEPLOY_SCRIPT_PATH);
  } catch {
    return NextResponse.json(
      {
        error: `auto-deploy.sh not found at ${DEPLOY_SCRIPT_PATH}. Run dashboard/scripts/install-auto-deploy.sh first.`,
      },
      { status: 500 },
    );
  }

  await fs.mkdir(dirname(DEPLOY_LOG_PATH), { recursive: true });

  // Wrap open/spawn/close in try/finally so the fd is always closed even
  // when spawn throws synchronously (PATH lookup race, ENOMEM). Previously
  // the parent's logFh.close() lived in the happy path, so a spawn failure
  // leaked the file descriptor.
  const logFh = await open(DEPLOY_LOG_PATH, "a");
  try {
    const logFd = logFh.fd;
    // Wait for either 'spawn' (kernel duped the fd) or 'error' (spawn
    // failed). Without this we'd respond {accepted:true, pid} even when
    // /bin/bash didn't exist or the kernel rejected the spawn — the client
    // would then poll the deploy-status path for a job that never ran.
    // D-110: Pass a minimal env to the deploy subprocess. Full process.env
    // would forward OPENCLAW_TOKEN, AWS keys, ANTHROPIC_API_KEY, etc., which
    // the deploy script doesn't need and could leak via logs or env dumps.
    // Operators can opt back into full passthrough via AUTO_DEPLOY_FULL_ENV=1.
    const minimalEnv: NodeJS.ProcessEnv =
      process.env.AUTO_DEPLOY_FULL_ENV === "1"
        ? { ...process.env, AUTO_DEPLOY_TRIGGER: "manual" }
        : ({
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: process.env.HOME ?? "",
            USER: process.env.USER ?? "",
            LANG: process.env.LANG ?? "en_US.UTF-8",
            SHELL: process.env.SHELL ?? "/bin/bash",
            AUTO_DEPLOY_TRIGGER: "manual",
          } as unknown as NodeJS.ProcessEnv);
    const child = spawn("/bin/bash", [DEPLOY_SCRIPT_PATH], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: minimalEnv,
    });

    const spawned = await new Promise<{ ok: true } | { ok: false; error: string }>(
      (resolve) => {
        const onError = (err: Error) => {
          child.removeListener("spawn", onSpawn);
          resolve({ ok: false, error: err.message || "spawn failed" });
        };
        const onSpawn = () => {
          child.removeListener("error", onError);
          resolve({ ok: true });
        };
        child.once("error", onError);
        child.once("spawn", onSpawn);
      },
    );

    if (!spawned.ok) {
      return NextResponse.json({ error: spawned.error }, { status: 500 });
    }

    // Detach the child only AFTER the kernel has duped our fd into it; if we
    // unref before the spawn event the parent could exit before the dup2 was
    // observed under unusual scheduling.
    child.unref();
    // We deliberately drop the pid from the response: with detached:true +
    // unref() the caller has no observability into the child, and PID is
    // race-prone (PIDs can be reused). Clients should poll the status file
    // (DEPLOY_STATUS_PATH) instead.
    return NextResponse.json({ accepted: true });
  } finally {
    await logFh.close().catch(() => {
      /* ignore — child has already duped the fd */
    });
  }
});
