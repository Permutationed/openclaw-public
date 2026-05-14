import { test, expect, describe, mock } from "bun:test";
import { EventEmitter } from "node:events";

/** D#2 gateway token rotation: a fresh connect picks up the new token. */
describe("D#2 gateway token rotation", () => {
  type WSConstructorArgs = {
    url: string;
    headers?: Record<string, string>;
  };
  const captures: WSConstructorArgs[] = [];
  class FakeWS extends EventEmitter {
    constructor(url: string, opts?: { headers?: Record<string, string> }) {
      super();
      captures.push({ url, headers: opts?.headers });
      queueMicrotask(() => this.emit("open"));
    }
    close() {}
    send() {}
    readyState = 1;
    static OPEN = 1;
  }
  mock.module("ws", () => ({ default: FakeWS, OPEN: 1 }));

  test("constructor without explicit token resolves token at every connect()", async () => {
    captures.length = 0;
    process.env.OPENCLAW_TOKEN = "token-A";
    const { OpenClawGateway, resetGatewaySingletonForTokenRotation } = await import(
      "../gateway"
    );
    resetGatewaySingletonForTokenRotation();
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/");
    await gw.connect();
    expect(captures.length).toBe(1);
    expect(captures[0]!.headers?.Authorization).toBe("Bearer token-A");
    gw.disconnect();

    // Rotate the token and reconnect — the new connect must pick it up.
    process.env.OPENCLAW_TOKEN = "token-B";
    await gw.connect();
    expect(captures.length).toBe(2);
    expect(captures[1]!.headers?.Authorization).toBe("Bearer token-B");
    gw.disconnect();
  });

  test("explicit-token constructor still uses the override (back-compat)", async () => {
    captures.length = 0;
    const { OpenClawGateway } = await import("../gateway");
    const gw = new OpenClawGateway("ws://127.0.0.1:9999/", "explicit-token");
    process.env.OPENCLAW_TOKEN = "should-be-ignored";
    await gw.connect();
    expect(captures.length).toBe(1);
    expect(captures[0]!.headers?.Authorization).toBe("Bearer explicit-token");
    gw.disconnect();
  });

  test("resetGatewaySingletonForTokenRotation clears the cached singleton", async () => {
    const { getGateway, resetGatewaySingletonForTokenRotation } = await import(
      "../gateway"
    );
    const a = getGateway();
    resetGatewaySingletonForTokenRotation();
    const b = getGateway();
    expect(a).not.toBe(b);
  });
});
