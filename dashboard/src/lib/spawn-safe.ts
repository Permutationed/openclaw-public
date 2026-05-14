import { spawn } from "node:child_process";

export interface SpawnResult {
  stdout: string;
  stderr: string;
  code: number | null;
  argv: string[];
}

export interface SpawnOpts {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

/**
 * Spawn a child process and pipe `body` to its stdin instead of embedding
 * it in argv. This keeps sensitive content (prompts, secrets) out of the
 * process argument list where it would be visible via `ps`/`/proc/<pid>/cmdline`.
 *
 * Never throws — always resolves to a SpawnResult.
 */
export async function spawnWithStdinBody(
  bin: string,
  args: string[],
  body: string,
  opts: SpawnOpts = {},
): Promise<SpawnResult> {
  const argv = [bin, ...args];
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (opts.timeoutMs != null) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, opts.timeoutMs);
    }

    const settle = (code: number | null) => {
      if (timer !== null) clearTimeout(timer);
      resolve({ stdout, stderr, code, argv });
    };

    child.on("close", (code) => {
      settle(code);
    });

    child.on("error", () => {
      // e.g. ENOENT, or AbortError from AbortSignal
      settle(1);
    });

    // Write body to stdin then close it so the child sees EOF.
    child.stdin.end(body, "utf8");
  });
}
