import { test, expect, describe } from "bun:test";
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reclaimIfStale } from "../file-lock";

describe("reclaimIfStale (BUG_AUDIT #033)", () => {
  test("does NOT unlink lock owned by a live process", () => {
    const dir = join(tmpdir(), `reclaim-live-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "test.lock");
    writeFileSync(
      path,
      JSON.stringify({ pid: process.pid, ctime: Date.now() - 60_000 }),
      "utf8",
    );
    const result = reclaimIfStale(path);
    expect(result).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  test("DOES unlink lock owned by a dead pid", () => {
    const dir = join(tmpdir(), `reclaim-dead-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "test.lock");
    // pid 999999 is almost certainly not alive on any test system
    writeFileSync(
      path,
      JSON.stringify({ pid: 999999, ctime: Date.now() - 60_000 }),
      "utf8",
    );
    // Verify it is in fact dead before asserting
    let alive = true;
    try { process.kill(999999, 0); } catch { alive = false; }
    if (alive) {
      // If 999999 somehow exists, skip the assertion (exceedingly rare)
      return;
    }
    const result = reclaimIfStale(path);
    expect(result).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("does NOT unlink unparseable lock", () => {
    const dir = join(tmpdir(), `reclaim-bad-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "test.lock");
    writeFileSync(path, "not-valid-json-or-pid\n", "utf8");
    const result = reclaimIfStale(path);
    expect(result).toBe(false);
    expect(existsSync(path)).toBe(true);
  });
});
