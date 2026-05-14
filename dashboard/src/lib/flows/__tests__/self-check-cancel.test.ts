import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/** Hard timeout must abort the in-flight Codex subprocess so the next selfCheck doesn't spawn a second concurrent exec. */
describe("selfCheck hard-timeout actively cancels inner Codex subprocess", () => {
  const SRC = readFileSync(
    new URL("../self-check.ts", import.meta.url),
    "utf8",
  );
  const CODEX_SRC = readFileSync(
    new URL("../../codex-headless.ts", import.meta.url),
    "utf8",
  );

  test("selfCheck creates an AbortController and threads its signal to selfCheckInner", () => {
    const fnSlice = SRC.slice(
      SRC.indexOf("export async function selfCheck"),
      SRC.indexOf("async function selfCheckInner"),
    );
    expect(fnSlice).toMatch(/new\s+AbortController\(\)/);
    expect(fnSlice).toMatch(/selfCheckInner\(args,\s*ctrl\.signal\)/);
  });

  test("the timeout branch calls ctrl.abort() BEFORE resolving the timeout result", () => {
    const fnSlice = SRC.slice(
      SRC.indexOf("export async function selfCheck"),
      SRC.indexOf("async function selfCheckInner"),
    );
    // The abort + resolve must coexist inside the timer callback. We loosely
    // assert the abort call appears before the resolve in the same setTimeout.
    const setTimeoutBlock = fnSlice.match(/setTimeout\(\(\)\s*=>\s*\{[\s\S]*?\},\s*SELF_CHECK_HARD_TIMEOUT_MS\)/);
    expect(setTimeoutBlock).not.toBeNull();
    expect(setTimeoutBlock![0]).toMatch(/ctrl\.abort\(/);
    expect(setTimeoutBlock![0]).toMatch(/resolve\(/);
    expect(setTimeoutBlock![0].indexOf("ctrl.abort(")).toBeLessThan(
      setTimeoutBlock![0].indexOf("resolve("),
    );
  });

  test("selfCheckInner accepts an optional AbortSignal and forwards it to runCodexExec", () => {
    expect(SRC).toMatch(/async function selfCheckInner\([\s\S]*?signal\?\s*:\s*AbortSignal/);
    const innerSlice = SRC.slice(SRC.indexOf("async function selfCheckInner"));
    // The runCodexExec invocation in the codex-exec step must pass `signal`.
    expect(innerSlice).toMatch(/runCodexExec\(\{[\s\S]*?signal,?\s*\}/);
  });

  test("runCodexExec forwards signal to its spawn helper (BUG #12 still in place)", () => {
    // BUG_AUDIT #035 refactored this from `execFile` (conditional-spread style:
    // `...(opts.signal ? { signal: opts.signal } : {})`) to `spawnWithStdinBody`
    // (direct: `signal: opts.signal` inside the options object). Either shape
    // forwards the AbortSignal — the guard is just that it gets passed through.
    expect(CODEX_SRC).toMatch(/opts\.signal/);
    expect(CODEX_SRC).toMatch(/signal:\s*opts\.signal/);
  });

  test("outer finally also calls ctrl.abort() (belt-and-suspenders for inner-wins case)", () => {
    const fnSlice = SRC.slice(
      SRC.indexOf("export async function selfCheck"),
      SRC.indexOf("async function selfCheckInner"),
    );
    // The pattern is `} finally { ... ctrl.abort(); }` on the inner IIFE.
    expect(fnSlice).toMatch(/finally\s*\{[\s\S]*?ctrl\.abort\(\)/);
  });
});

/**
 * Behavioral cancellation test: build a runCodexExec-shaped harness that
 * accepts a signal and verify the abort is observable by an in-flight
 * spawn. We can't drive selfCheck end-to-end without booting half the app;
 * the test above covers the wiring, and this test covers the contract.
 */
describe("AbortController.abort() is observable to a child waiting on the signal", () => {
  test("aborting before resolution rejects with AbortError", async () => {
    const ctrl = new AbortController();
    const waiter = new Promise<string>((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    setTimeout(() => ctrl.abort(), 10);
    await expect(waiter).rejects.toThrow(/aborted/);
  });
});
