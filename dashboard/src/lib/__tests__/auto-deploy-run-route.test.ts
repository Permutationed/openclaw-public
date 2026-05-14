import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Source-level guards for /api/auto-deploy/run/route.ts.
 *
 * Regression: see bug-audit-2 "auto-deploy/run leaks file descriptor on spawn
 * failure and double-uses it" + "returns pid of detached process the caller
 * can't interact with — misleading API".
 */
describe("api/auto-deploy/run route guards", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/auto-deploy/run/route.ts"),
    "utf8",
  );

  test("logFh.close() lives in a finally block so it runs on spawn failure", () => {
    expect(SRC).toMatch(/finally\s*{[^}]*logFh\.close\(\)/m);
  });

  test("waits for child 'spawn' event before responding", () => {
    expect(SRC).toMatch(/child\.once\(['"]spawn['"]/);
  });

  test("listens for 'error' event so spawn failures surface as 500", () => {
    expect(SRC).toMatch(/child\.once\(['"]error['"]/);
  });

  test("does not return pid (avoids racy interactability claim)", () => {
    // Body should be `{accepted: true}` without `pid: child.pid` (the latter
    // implies the caller can kill(pid, ...) which is unsafe with unref()).
    expect(SRC).not.toMatch(/pid:\s*child\.pid/);
  });
});
