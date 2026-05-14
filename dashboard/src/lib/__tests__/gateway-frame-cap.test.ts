import { test, expect, describe } from "bun:test";
import { handleGatewayMessage } from "@/lib/gateway";

/**
 * BUG_AUDIT #086: WS frames over 1MB must be rejected before JSON.parse.
 */
describe("gateway WS frame cap (BUG_AUDIT #086)", () => {
  test("WS frames over 1MB are rejected before parsing", () => {
    const closeCalls: Array<[number, string]> = [];
    const mockWs = {
      close: (code: number, reason: string) => {
        closeCalls.push([code, reason]);
      },
      send: () => {},
    };

    let parseCalled = false;
    const mockParse = (_data: unknown) => {
      parseCalled = true;
      return {};
    };

    const bigBuf = Buffer.alloc(2_000_000);
    handleGatewayMessage(mockWs as never, bigBuf, { jsonParse: mockParse });

    expect(closeCalls.length).toBe(1);
    expect(closeCalls[0][0]).toBe(1009);
    expect(parseCalled).toBe(false);
  });

  test("WS frames under 1MB are parsed normally", () => {
    const closeCalls: number[] = [];
    const mockWs = {
      close: (code: number) => { closeCalls.push(code); },
      send: () => {},
    };

    let parseCalled = false;
    const mockParse = (_data: unknown) => {
      parseCalled = true;
      return {};
    };

    const smallBuf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }));
    handleGatewayMessage(mockWs as never, smallBuf, { jsonParse: mockParse });

    expect(closeCalls.length).toBe(0);
    expect(parseCalled).toBe(true);
  });
});
