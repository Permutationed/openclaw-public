/**
 * BUG_AUDIT regression tests for voice/state.ts.
 * Covers: #112 (invalid voice session timestamp).
 */
import { describe, test, expect } from "bun:test";
import { safeIsoFromMaybeTimestamp, readVoiceState } from "../state";

describe("BUG_AUDIT #112 — invalid voice timestamp falls back to fallbackMs", () => {
  test("non-ISO string returns the fallback's ISO", () => {
    const fb = Date.UTC(2026, 4, 1, 12, 0, 0);
    expect(safeIsoFromMaybeTimestamp("not-a-date", fb)).toBe(
      new Date(fb).toISOString(),
    );
  });

  test("null/undefined/empty all return fallback", () => {
    const fb = 1700000000000;
    expect(safeIsoFromMaybeTimestamp(null, fb)).toBe(new Date(fb).toISOString());
    expect(safeIsoFromMaybeTimestamp(undefined, fb)).toBe(new Date(fb).toISOString());
    expect(safeIsoFromMaybeTimestamp("", fb)).toBe(new Date(fb).toISOString());
  });

  test("a numeric ms value is honored", () => {
    const ms = Date.UTC(2026, 0, 1);
    expect(safeIsoFromMaybeTimestamp(ms, 0)).toBe(new Date(ms).toISOString());
  });

  test("a real ISO string is honored", () => {
    const iso = "2026-05-01T12:00:00.000Z";
    expect(safeIsoFromMaybeTimestamp(iso, 0)).toBe(iso);
  });

  test("readVoiceState does not throw on garbage establishedAt", async () => {
    const state = await readVoiceState({
      probeAlive: () => ({ alive: true, reason: "ok" }),
      listAuditEvents: () => [],
      readRules: () => [],
      readActive: () => ({
        id: "live-target",
        label: "test",
        establishedAt: "not-a-real-date",
        expiresAt: undefined,
      }),
    });
    // Active session synthesised without throwing.
    const active = state.huddles.find((h) => h.id.startsWith("active:"));
    expect(active).toBeDefined();
    // The time string should be HH:MM (something parseable by the
    // fallback path). It must NOT contain "Invalid Date" or "NaN".
    expect(active?.time).toMatch(/^\d{2}:\d{2}$/);
  });
});
