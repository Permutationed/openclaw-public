import { describe, expect, test } from "bun:test";
import { runDispatchLoop } from "../worker";

describe("runDispatchLoop respects AbortSignal", () => {
  test("stops sending after signal aborts mid-loop", async () => {
    let calls = 0;
    const sendFn = async (_item: number, _opts?: { signal?: AbortSignal }) => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
    };
    const ctrl = new AbortController();
    const p = runDispatchLoop({ items: [1, 2, 3, 4, 5], sendFn, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 70);
    await p;
    expect(calls).toBeLessThanOrEqual(2);
  });
  test("propagates signal into sendFn", async () => {
    let sawSignal = false;
    await runDispatchLoop({
      items: [1],
      sendFn: async (_item: number, opts?: { signal?: AbortSignal }) => {
        sawSignal = Boolean(opts?.signal);
      },
    });
    expect(sawSignal).toBe(true);
  });
});
