import { test, expect, describe, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { hyperAsk, hyperCorrect, hyperListOpenQuestions } from "../cli-client";

type SpawnArgs = { bin: string; args: string[] };

function makeFakeSpawn(opts: {
  stdout?: string;
  exitCode?: number;
  stderr?: string;
  neverClose?: boolean;
}): { spawnFn: (...args: unknown[]) => unknown; captured: SpawnArgs } {
  const captured: SpawnArgs = { bin: "", args: [] };
  const spawnFn = (bin: string, args: string[]) => {
    captured.bin = bin;
    captured.args = args;

    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: (sig?: string) => void;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};

    queueMicrotask(() => {
      if (opts.neverClose) return;
      if (opts.stdout) proc.stdout.emit("data", Buffer.from(opts.stdout));
      if (opts.stderr) proc.stderr.emit("data", Buffer.from(opts.stderr));
      proc.emit("close", opts.exitCode ?? 0);
    });

    return proc;
  };
  return { spawnFn: spawnFn as unknown as (...args: unknown[]) => unknown, captured };
}

describe("hyperAsk", () => {
  test("spawns CLAUDE_BIN with -p and prompt containing question + mcp__hyper__ask", async () => {
    const { spawnFn, captured } = makeFakeSpawn({ stdout: "Pricing is $X" });
    await hyperAsk("What does Hyper say about pricing?", { _spawn: spawnFn as never });
    expect(captured.args[0]).toBe("-p");
    expect(captured.args[1]).toContain("mcp__hyper__ask");
    expect(captured.args[1]).toContain("What does Hyper say about pricing?");
  });

  test("returns stdout from fake spawn", async () => {
    const { spawnFn } = makeFakeSpawn({ stdout: "Pricing is $X" });
    const result = await hyperAsk("pricing?", { _spawn: spawnFn as never });
    expect(result).toBe("Pricing is $X");
  });
});

describe("hyperCorrect", () => {
  test("returns { ok: true } when stdout contains OK", async () => {
    const { spawnFn } = makeFakeSpawn({ stdout: "OK" });
    const result = await hyperCorrect("pricing.tier", "Pro plan $49/mo", "updated pricing", { _spawn: spawnFn as never });
    expect(result).toEqual({ ok: true });
  });

  test("returns { ok: false } when stdout does not contain OK", async () => {
    const { spawnFn } = makeFakeSpawn({ stdout: "Error: something went wrong" });
    const result = await hyperCorrect("pricing.tier", "Pro plan $49/mo", "updated pricing", { _spawn: spawnFn as never });
    expect(result).toEqual({ ok: false });
  });

  test("prompt includes memoryRef, newValue, and reason verbatim", async () => {
    const { spawnFn, captured } = makeFakeSpawn({ stdout: "OK" });
    await hyperCorrect("my.ref.key", "exact-value", "exact-reason", { _spawn: spawnFn as never });
    const prompt = captured.args[1];
    expect(prompt).toContain("my.ref.key");
    expect(prompt).toContain("exact-value");
    expect(prompt).toContain("exact-reason");
  });
});

describe("hyperListOpenQuestions", () => {
  test("splits stdout on newlines and filters empty lines", async () => {
    const { spawnFn } = makeFakeSpawn({ stdout: "Q1: foo\nQ2: bar\n\nQ3: baz\n" });
    const result = await hyperListOpenQuestions({ _spawn: spawnFn as never });
    expect(result).toEqual(["Q1: foo", "Q2: bar", "Q3: baz"]);
  });
});

describe("error handling", () => {
  test("non-zero exit rejects with error including exit code and stderr tail", async () => {
    const { spawnFn } = makeFakeSpawn({ exitCode: 1, stderr: "fatal: something bad happened" });
    await expect(hyperAsk("x?", { _spawn: spawnFn as never })).rejects.toThrow(/claude exited 1/);
  });

  test("non-zero exit error message includes stderr tail", async () => {
    const { spawnFn } = makeFakeSpawn({ exitCode: 1, stderr: "fatal: something bad happened" });
    await expect(hyperAsk("x?", { _spawn: spawnFn as never })).rejects.toThrow(/something bad happened/);
  });

  test("timeout: never-closing spawn rejects with timed out error", async () => {
    const { spawnFn } = makeFakeSpawn({ neverClose: true });
    await expect(
      hyperAsk("x?", { _spawn: spawnFn as never, _timeoutMs: 50 }),
    ).rejects.toThrow(/timed out/);
  });

  test("spawn error event rejects with the error", async () => {
    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: (sig?: string) => void;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};

    let capturedProc: typeof proc | null = null;
    const spawnFn = () => {
      capturedProc = proc;
      return proc;
    };

    const promise = hyperAsk("x?", { _spawn: spawnFn as never });
    queueMicrotask(() => {
      capturedProc!.emit("error", new Error("ENOENT: claude not found"));
    });
    await expect(promise).rejects.toThrow("ENOENT: claude not found");
  });

  test("timeout path removes data listeners (no listener leak)", async () => {
    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: (sig?: string) => void;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};

    const trackingSpawn = () => {
      return proc;
    };

    const removeStdout = spyOn(proc.stdout, "removeListener");
    const removeStderr = spyOn(proc.stderr, "removeListener");

    const promise = hyperAsk("x?", { _spawn: trackingSpawn as never, _timeoutMs: 50 });
    await expect(promise).rejects.toThrow(/timed out/);

    expect(removeStdout).toHaveBeenCalledWith("data", expect.any(Function));
    expect(removeStderr).toHaveBeenCalledWith("data", expect.any(Function));
  });
});
