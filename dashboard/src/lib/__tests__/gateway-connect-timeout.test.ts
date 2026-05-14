// BUG_AUDIT #126 — handshake watchdog terminates the socket and rejects
// connect() if neither open nor close fires within the budget.
//
// Lives in its own file because bun's `mock.module` is process-wide and the
// existing gateway.test.ts has its own ws mock that emits open immediately.

import { test, expect, describe, mock } from "bun:test";
import { EventEmitter } from "node:events";

let terminatedCount = 0;
let mode: "hang" | "fast-open" = "hang";

class WSStub extends EventEmitter {
  constructor(_url: string, _opts?: unknown) {
    super();
    if (mode === "fast-open") {
      queueMicrotask(() => this.emit("open"));
    }
    // mode === "hang" emits nothing — simulates DNS hang / SYN drop /
    // mid-upgrade silence.
  }
  close() {}
  terminate() {
    terminatedCount += 1;
    // Real `ws` library emits `close` after `terminate()`; mirror that so
    // the gateway's onClose path runs.
    queueMicrotask(() => this.emit("close"));
  }
  on(event: string, cb: (...args: unknown[]) => void): this {
    return super.on(event, cb);
  }
}

mock.module("ws", () => ({ default: WSStub }));

describe("OpenClawGateway.connect — BUG_AUDIT #126 connect timeout", () => {
  test("rejects with timeout error when no open/close fires within budget", async () => {
    terminatedCount = 0;
    mode = "hang";
    const { OpenClawGateway } = await import("../gateway");
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/", "test-token", {
      connectTimeoutMs: 100,
    });
    await expect(gw.connect()).rejects.toThrow(/timed out after 100ms/);
    expect(terminatedCount).toBe(1);
    gw.disconnect();
  });

  test("does NOT timeout when open arrives before budget elapses", async () => {
    terminatedCount = 0;
    mode = "fast-open";
    const { OpenClawGateway } = await import("../gateway");
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/", "test-token-2", {
      connectTimeoutMs: 10_000,
    });
    await gw.connect();
    expect(gw.isConnected).toBe(true);
    expect(terminatedCount).toBe(0);
    gw.disconnect();
  });
});
