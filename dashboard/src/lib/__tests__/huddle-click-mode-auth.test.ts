import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M4 fix: in both GET and POST handlers, `requireRouteAuth(req)` must run
 * BEFORE `ensureBooted()` so an unauthenticated request can't trigger
 * watcher / scheduler / janitor startup or secret hydration as a side effect
 * of an auth failure.
 */
describe("M4 — huddle click-mode auth runs before ensureBooted", () => {
  const RAW = readFileSync(
    join(process.cwd(), "src/app/api/huddle/click-mode/route.ts"),
    "utf8",
  );
  // Strip line + block comments so a `// ensureBooted` mention in the M4
  // explanatory comment doesn't outrank the actual call site.
  const SRC = RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  function relativeOrder(handler: "GET" | "POST"): {
    auth: number;
    boot: number;
  } {
    const fnIdx = SRC.indexOf(`function ${handler}(`);
    expect(fnIdx).toBeGreaterThan(-1);
    // Look only inside the handler body (until the next top-level `export`).
    const nextExport = SRC.indexOf("export ", fnIdx + 1);
    const body = SRC.slice(fnIdx, nextExport > 0 ? nextExport : SRC.length);
    const auth = body.indexOf("requireRouteAuth(");
    const boot = body.indexOf("ensureBooted(");
    expect(auth).toBeGreaterThan(-1);
    expect(boot).toBeGreaterThan(-1);
    return { auth, boot };
  }

  test("GET handler calls requireRouteAuth before ensureBooted", () => {
    const { auth, boot } = relativeOrder("GET");
    expect(auth).toBeLessThan(boot);
  });

  test("POST handler calls requireRouteAuth before ensureBooted", () => {
    const { auth, boot } = relativeOrder("POST");
    expect(auth).toBeLessThan(boot);
  });
});
