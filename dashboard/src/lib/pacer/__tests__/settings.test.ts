import { test, expect, describe, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempHome: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "pacer-settings-"));
  process.env.HOME = tempHome;
  // bust env module cache so it reads new HOME
  delete require.cache[require.resolve("@/lib/env")];
  delete require.cache[require.resolve("../settings")];
});

describe("pacer settings", () => {
  test("readPacer returns defaults when no file exists", async () => {
    const { readPacer, DEFAULT_PACER } = await import("../settings");
    const cfg = readPacer("email");
    expect(cfg).toEqual({ ...DEFAULT_PACER });
  });

  test("writePacer round-trips through readPacer", async () => {
    const { readPacer, writePacer } = await import("../settings");
    const written = await writePacer("email", {
      enabled: true,
      burstTotal: 10,
      burstWindowMinutes: 60,
      quietHoursLocal: "23-6",
      source: { kind: "leads", minConfidence: 0.8 },
    });
    const read = readPacer("email");
    expect(read).toEqual(written);
    expect(read.enabled).toBe(true);
    expect(read.burstTotal).toBe(10);
    if (read.source.kind === "leads") {
      expect(read.source.minConfidence).toBe(0.8);
    }
  });

  test("patchPacer merges into existing config", async () => {
    const { readPacer, writePacer, patchPacer } = await import("../settings");
    await writePacer("linkedin", {
      enabled: true,
      burstTotal: 5,
      burstWindowMinutes: 30,
      source: { kind: "csv" },
    });
    await patchPacer("linkedin", { enabled: false });
    const read = readPacer("linkedin");
    expect(read.enabled).toBe(false);
    expect(read.burstTotal).toBe(5);
  });

  test("normalize clamps invalid burstTotal", async () => {
    const { writePacer, readPacer, DEFAULT_PACER } = await import("../settings");
    await writePacer("x", {
      ...DEFAULT_PACER,
      burstTotal: -10,
    });
    const cfg = readPacer("x");
    expect(cfg.burstTotal).toBeGreaterThanOrEqual(1);
  });

  test("normalize defaults invalid source kind to csv", async () => {
    const { patchPacer, readPacer } = await import("../settings");
    // @ts-expect-error: simulating malformed input
    await patchPacer("email", { source: { kind: "weird" } });
    const cfg = readPacer("email");
    expect(cfg.source.kind).toBe("csv");
  });
});

describe("pacer settings — email-campaign source", () => {
  beforeEach(() => {
    const tempHome = mkdtempSync(join(tmpdir(), "pacer-settings-"));
    process.env.HOME = tempHome;
    delete require.cache[require.resolve("@/lib/env")];
    delete require.cache[require.resolve("../settings")];
  });

  test("normalizes a minimal email-campaign source", async () => {
    const { patchPacer, readPacer } = await import("../settings");
    const next = await patchPacer("email", {
      source: { kind: "email-campaign", slug: "default", template: "Hi <name>" },
    });
    expect(next.source).toEqual({
      kind: "email-campaign",
      slug: "default",
      template: "Hi <name>",
    });
    expect(readPacer("email").source).toEqual(next.source);
  });

  test("slugifies an unsafe slug and preserves lastResearchAt", async () => {
    const { patchPacer } = await import("../settings");
    const next = await patchPacer("email", {
      source: {
        kind: "email-campaign",
        slug: "Spring '26 Campaign!!",
        template: "T",
        lastResearchAt: "2026-05-04T00:00:00Z",
      },
    });
    if (next.source.kind !== "email-campaign") throw new Error("wrong kind");
    expect(next.source.slug).toMatch(/^[a-z0-9-]+$/);
    expect(next.source.slug.length).toBeGreaterThan(0);
    expect(next.source.lastResearchAt).toBe("2026-05-04T00:00:00Z");
  });

  test("falls back to slug 'default' when slug is empty", async () => {
    const { patchPacer } = await import("../settings");
    const next = await patchPacer("email", {
      source: { kind: "email-campaign", slug: "", template: "" },
    });
    if (next.source.kind !== "email-campaign") throw new Error("wrong kind");
    expect(next.source.slug).toBe("default");
  });
});
