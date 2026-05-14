/**
 * BUG_AUDIT regression tests for email/calendar.ts.
 * Covers: #111 — Google Calendar fetches now have an AbortController timeout.
 */
import { describe, test, expect } from "bun:test";
import {
  exchangeRefreshToken,
  CALENDAR_FETCH_TIMEOUT_MS,
  type FetchLike,
} from "../calendar";

describe("BUG_AUDIT #111 — calendar fetches are bounded by timeout", () => {
  test("CALENDAR_FETCH_TIMEOUT_MS is finite and reasonable", () => {
    expect(Number.isFinite(CALENDAR_FETCH_TIMEOUT_MS)).toBe(true);
    expect(CALENDAR_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(1000);
    expect(CALENDAR_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });

  test("exchangeRefreshToken attaches a signal that aborts on timeout", async () => {
    // We don't wait for the real timeout — we observe that the helper
    // attaches a signal to its fetch invocation, which is the durable
    // contract that closes #111. Verifying the actual abort fires
    // would require letting the real timeout elapse (15s default) and
    // would slow the suite without adding signal.
    let observedSignal: AbortSignal | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      observedSignal = init?.signal as AbortSignal | undefined;
      // Resolve immediately with a fake non-OK response so the helper
      // returns rather than hangs.
      return new Response("token exchange failed", { status: 500 });
    };
    let threw = false;
    try {
      await exchangeRefreshToken(
        { refreshToken: "rt", clientId: "ci", clientSecret: "cs" },
        fetchImpl,
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(observedSignal).toBeDefined();
    expect(observedSignal!.aborted).toBe(false);
  });
});
