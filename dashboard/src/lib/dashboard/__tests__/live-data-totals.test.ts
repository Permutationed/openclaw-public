import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// vi.hoisted runs before vi.mock hoisting, so tmpSessionsDir is available
// when the mock factory executes.
const { tmpSessionsDir } = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  return { tmpSessionsDir: mkdtempSync(join(tmpdir(), "live-data-totals-")) };
});

vi.mock("@/lib/env", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      SESSIONS_DIR: tmpSessionsDir,
    },
  };
});

// Import AFTER mock is set up.
import { countSessionsSince, loadSessionMetas } from "@/lib/dashboard/live-data";

const SESSION_COUNT = 600;

beforeAll(() => {
  // Seed sessions.json with SESSION_COUNT entries, each with a recent updatedAt.
  const now = Date.now();
  const sessions = Array.from({ length: SESSION_COUNT }, (_, i) => ({
    id: `session-${String(i).padStart(6, "0")}`,
    updatedAt: new Date(now - i * 1000).toISOString(),
    createdAt: new Date(now - i * 1000).toISOString(),
  }));
  writeFileSync(join(tmpSessionsDir, "sessions.json"), JSON.stringify(sessions), "utf8");
});

afterAll(() => {
  try {
    rmSync(tmpSessionsDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe("countSessionsSince — BUG_AUDIT #095", () => {
  it("returns the full session count (600), not the capped page count (500)", async () => {
    const total = await countSessionsSince(0);
    expect(total).toBe(SESSION_COUNT);
  });

  it("loadSessionMetas() still returns at most 80 rows (page cap intact)", async () => {
    const rows = await loadSessionMetas();
    expect(rows.length).toBeLessThanOrEqual(80);
  });
});
