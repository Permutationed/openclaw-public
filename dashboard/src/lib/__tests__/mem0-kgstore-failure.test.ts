import { describe, expect, test } from "bun:test";
import { KGStore } from "@/lib/mem0";
import type { Actor, ActionType } from "@/lib/types";

/**
 * BUG_AUDIT #037: KGStore.add must surface gbrain write failures so callers'
 * .catch retry logic can run. Previously the catch block only logged and
 * resolved silently — callers got a resolved promise on gbrain failure.
 */
describe("KGStore gbrain failure propagation (BUG_AUDIT #037)", () => {
  const baseMetadata = {
    sessionId: "test-session-id-123",
    actor: "user" as Actor,
    actionType: "tool_call" as ActionType,
    timestamp: new Date().toISOString(),
    eventId: "evt-test-001",
  };

  test("KGStore.add rejects when injected gbrainPut fails", async () => {
    const failingPut = async (_slug: string, _page: string, _opts?: unknown) => {
      throw new Error("gbrain write failure: disk full");
    };

    const store = new KGStore({ _gbrainPut: failingPut });
    await expect(
      store.add("important tool call output that should not be dropped", baseMetadata),
    ).rejects.toThrow("gbrain write failure");
  });

  test("KGStore.add resolves when injected gbrainPut succeeds", async () => {
    let called = false;
    const successPut = async (_slug: string, _page: string, _opts?: unknown) => {
      called = true;
    };

    const store = new KGStore({ _gbrainPut: successPut });
    await expect(
      store.add("a valid tool call output with enough content", baseMetadata),
    ).resolves.toBeUndefined();
    expect(called).toBe(true);
  });

  test("KGStore.add skips (resolves) for noise/short text without calling gbrainPut", async () => {
    let called = false;
    const trackingPut = async (_slug: string, _page: string, _opts?: unknown) => {
      called = true;
    };

    const store = new KGStore({ _gbrainPut: trackingPut });
    // Too short — isNoise returns true; should skip without calling gbrainPut
    await store.add("ok", baseMetadata);
    expect(called).toBe(false);
  });

  test("KGStore.add skips (resolves) for non-high-signal actionType", async () => {
    let called = false;
    const trackingPut = async (_slug: string, _page: string, _opts?: unknown) => {
      called = true;
    };

    const store = new KGStore({ _gbrainPut: trackingPut });
    await store.add(
      "some long enough text that is not noise and has enough characters to pass filters",
      { ...baseMetadata, actionType: "heartbeat" as ActionType },
    );
    expect(called).toBe(false);
  });
});
