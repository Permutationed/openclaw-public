import { test, expect, describe, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";

/** Source-level invariants for gateway.ts plus a behavioral smoke ensuring concurrent connect() is single-flight. */
describe("gateway.ts invariants", () => {
  const SRC = readFileSync(join(process.cwd(), "src/lib/gateway.ts"), "utf8");

  test("connectingPromise is set exactly once at the outer level", () => {
    // Only ONE assignment to `this.connectingPromise = local;` (the outer one),
    // and a guarded clear inside the finally.
    const setMatches = SRC.match(/this\.connectingPromise\s*=\s*local/g) ?? [];
    expect(setMatches.length).toBe(1);
    // Total assignments to `this.connectingPromise` should be exactly 2:
    //   1) `this.connectingPromise = local;`
    //   2) `this.connectingPromise = null;` inside the outer finally.
    // The bug was an additional assignment from inside onError/onClose
    // callbacks; if either reappears, this count goes up.
    // Exclude `===` comparisons by requiring the next char isn't `=`.
    const allAssigns = SRC.match(/this\.connectingPromise\s*=(?!=)/g) ?? [];
    expect(allAssigns.length).toBe(2);
  });

  test("handleMessage drops non-numeric ids loudly", () => {
    expect(SRC).toMatch(/non-numeric id/);
    expect(SRC).toMatch(/Number\.isFinite\(numericId\)/);
  });

  test("call accepts optional validate predicate", () => {
    expect(SRC).toMatch(/validate\?\s*:\s*\(x:\s*unknown\)\s*=>\s*x is T/);
  });
});

/** Behavioral runtime smoke: two concurrent connect() calls construct exactly one WebSocket (single-flight). */
describe("OpenClawGateway.connect single-flight", () => {
  let constructed = 0;
  class FakeWS extends EventEmitter {
    constructor(_url: string, _opts?: unknown) {
      super();
      constructed += 1;
      // Defer the open to the next microtask so two parallel connect() calls
      // overlap on the same connectingPromise.
      queueMicrotask(() => this.emit("open"));
    }
    close() {}
    on(event: string, cb: (...args: unknown[]) => void): this {
      return super.on(event, cb);
    }
  }
  // ws default export is a class; mock-module substitutes it for the gateway
  // module under test.
  mock.module("ws", () => ({ default: FakeWS }));

  test("two concurrent connect() calls construct exactly one WebSocket", async () => {
    constructed = 0;
    const { OpenClawGateway } = await import("../gateway");
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/", "test-token");
    const a = gw.connect();
    const b = gw.connect();
    await Promise.all([a, b]);
    expect(constructed).toBe(1);
    expect(gw.isConnected).toBe(true);
    gw.disconnect();
  });

  test("a sequential second connect() after first completes does NOT re-construct", async () => {
    constructed = 0;
    const { OpenClawGateway } = await import("../gateway");
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/", "test-token");
    await gw.connect();
    expect(constructed).toBe(1);
    await gw.connect();
    // Already connected → no second WebSocket.
    expect(constructed).toBe(1);
    gw.disconnect();
  });
});

