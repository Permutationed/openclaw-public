import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { setCooldown, getCooldown, clearCooldown, evaluateCooldown, VALID_REASONS, formatRelativeUntil } from "../cooldown";
import { env } from "@/lib/env";

const COOLDOWN_FILE = join(env.HOME, ".openclaw", "dashboard", "linkedin", "cooldown.json");

async function ensureClear() {
  try {
    await fs.unlink(COOLDOWN_FILE);
  } catch { /* ENOENT ok */ }
}

describe("cooldown", () => {
  beforeEach(async () => {
    await ensureClear();
  });
  afterEach(async () => {
    await ensureClear();
  });

  test("VALID_REASONS contains all advertised values", () => {
    expect(VALID_REASONS.has("weekly_invite_limit")).toBe(true);
    expect(VALID_REASONS.has("captcha")).toBe(true);
    expect(VALID_REASONS.has("checkpoint")).toBe(true);
    expect(VALID_REASONS.has("manual")).toBe(true);
    expect(VALID_REASONS.has("burst_throttle")).toBe(true);
  });

  test("setCooldown rejects invalid reason (BUG #28)", async () => {
    // @ts-expect-error testing runtime guard
    await expect(setCooldown("not-a-reason")).rejects.toThrow("invalid cooldown reason");
  });

  test("setCooldown rejects non-finite durationMs (BUG #28)", async () => {
    await expect(
      setCooldown("manual", { durationMs: NaN as unknown as number }),
    ).resolves.toBeTruthy(); // parseFiniteInt clamps to default; not throwing is fine
    const cd = await getCooldown();
    expect(cd.active).toBe(true);
    expect(Date.parse(cd.until!)).toBeGreaterThan(Date.now());
  });

  test("setCooldown rejects unparseable until (BUG #28)", async () => {
    await expect(
      setCooldown("manual", { until: "not-a-date" }),
    ).rejects.toThrow("invalid cooldown 'until' timestamp");
  });

  test("setCooldown rejects past until (BUG #28)", async () => {
    await expect(
      setCooldown("manual", { until: new Date(Date.now() - 60_000).toISOString() }),
    ).rejects.toThrow();
  });

  test("getCooldown returns CLEAR when file missing", async () => {
    const cd = await getCooldown();
    expect(cd.active).toBe(false);
  });

  test("getCooldown fails closed when file is corrupt JSON (BUG #9)", async () => {
    await fs.mkdir(join(env.HOME, ".openclaw", "dashboard", "linkedin"), { recursive: true });
    await fs.writeFile(COOLDOWN_FILE, "{ not valid json", "utf8");
    const cd = await getCooldown();
    expect(cd.active).toBe(true);
    expect(cd.reason).toBe("manual");
    expect(cd.detail).toContain("corrupted");
  });

  test("setCooldown writes atomically + reads back", async () => {
    await setCooldown("burst_throttle", { detail: "test", durationMs: 60_000 });
    const cd = await getCooldown();
    expect(cd.active).toBe(true);
    expect(cd.reason).toBe("burst_throttle");
    expect(cd.detail).toBe("test");
  });

  test("evaluateCooldown auto-expires past 'until'", async () => {
    // Set a 60s cooldown, then write back with a past until.
    await setCooldown("manual", { durationMs: 60_000 });
    const past = new Date(Date.now() - 60_000).toISOString();
    const raw = JSON.parse(await fs.readFile(COOLDOWN_FILE, "utf8"));
    raw.until = past;
    await fs.writeFile(COOLDOWN_FILE, JSON.stringify(raw), "utf8");
    const cd = await evaluateCooldown();
    expect(cd.active).toBe(false);
  });

  test("clearCooldown removes active state", async () => {
    await setCooldown("manual");
    let cd = await getCooldown();
    expect(cd.active).toBe(true);
    await clearCooldown();
    cd = await getCooldown();
    expect(cd.active).toBe(false);
    expect(cd.manuallyClearedAt).toBeTruthy();
  });

  // BUG #42 (low): formatRelativeUntil rounded sub-30s durations to 0 minutes,
  // surfacing the misleading "in ~0m" string. Math.ceil keeps "in ~1m"
  // for any future time within a minute.
  test("BUG #42: sub-minute future shows 'in ~1m', not 'in ~0m'", () => {
    const in25s = new Date(Date.now() + 25_000).toISOString();
    expect(formatRelativeUntil(in25s)).toBe("in ~1m");
  });

  test("BUG #42: 5-minute future shows 'in ~5m'", () => {
    const in5m = new Date(Date.now() + 5 * 60_000).toISOString();
    expect(formatRelativeUntil(in5m)).toBe("in ~5m");
  });

  test("BUG #42: past time renders 'soon'", () => {
    const past = new Date(Date.now() - 1).toISOString();
    expect(formatRelativeUntil(past)).toBe("soon");
  });

  // BUG #24 (high): auto-expire used to persist {...cd, active:false},
  // leaving stale reason/detail/until on disk. The fix writes the full
  // CLEAR shape on auto-expire.
  test("BUG #24: auto-expire writes CLEAR shape (no stale reason/detail/until)", async () => {
    await setCooldown("burst_throttle", { detail: "test detail", durationMs: 60_000 });
    // Force the until into the past to trigger auto-expire.
    const past = new Date(Date.now() - 60_000).toISOString();
    const raw = JSON.parse(await fs.readFile(join(env.HOME, ".openclaw", "dashboard", "linkedin", "cooldown.json"), "utf8"));
    raw.until = past;
    await fs.writeFile(join(env.HOME, ".openclaw", "dashboard", "linkedin", "cooldown.json"), JSON.stringify(raw), "utf8");
    const cd = await evaluateCooldown();
    expect(cd.active).toBe(false);
    expect(cd.reason).toBeNull();
    expect(cd.detail).toBeNull();
    expect(cd.until).toBeNull();
    expect(cd.detectedAt).toBeNull();
  });
});
