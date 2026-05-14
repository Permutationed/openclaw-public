import { test, expect, describe } from "bun:test";
import { withTimeout, TimeoutError } from "../with-timeout";

describe("D#12 withTimeout aborts the supplied controller", () => {
  test("on timeout, the controller's signal becomes aborted", async () => {
    const controller = new AbortController();
    const slow = new Promise<string>(() => {
      /* never resolves */
    });
    let caught: unknown;
    try {
      await withTimeout(slow, 50, "slow", { controller });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TimeoutError);
    expect(controller.signal.aborted).toBe(true);
    // Reason matches the TimeoutError instance.
    expect(controller.signal.reason).toBeInstanceOf(TimeoutError);
  });

  test("happy path: settling before timeout does NOT abort the controller", async () => {
    const controller = new AbortController();
    const fast = Promise.resolve("ok");
    const result = await withTimeout(fast, 1_000, "fast", { controller });
    expect(result).toBe("ok");
    expect(controller.signal.aborted).toBe(false);
  });

  test("backwards-compat: omitting options preserves prior behavior (no abort target)", async () => {
    const slow = new Promise<string>(() => {});
    let caught: unknown;
    try {
      await withTimeout(slow, 25, "no-controller");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TimeoutError);
    // Nothing else to assert — the test asserts the call succeeds without a controller.
  });

  test("ai-prompt source passes its controller's signal into the SDK call", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(process.cwd(), "src/lib/pacer/sources/ai-prompt.ts"),
      "utf8",
    );
    expect(src).toMatch(/new AbortController\(\)/);
    expect(src).toMatch(/signal:\s*controller\.signal/);
    expect(src).toMatch(/\{\s*controller\s*\}/);
  });
});
