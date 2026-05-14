import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/app/api/reconciliation/run/route.ts"),
  "utf8",
);

describe("reconciliation/run/route source guards", () => {
  test("imports withRouteAuth", () => {
    expect(SRC).toMatch(/import\s*{[^}]*withRouteAuth[^}]*}\s*from\s*"@\/lib\/route-auth"/);
  });

  test("exports POST wrapped in withRouteAuth", () => {
    expect(SRC).toMatch(/export\s+const\s+POST\s*=\s*withRouteAuth\s*\(/);
  });

  test("calls runCycle from @/lib/reconciliation/daemon", () => {
    expect(SRC).toMatch(/runCycle/);
    expect(SRC).toMatch(/@\/lib\/reconciliation\/daemon/);
  });

  test("awaits runCycle and returns { ok: true, result }", () => {
    expect(SRC).toMatch(/await\s+runCycle/);
    expect(SRC).toMatch(/ok:\s*true/);
    expect(SRC).toMatch(/result/);
  });

  test("catches errors and returns { ok: false, error } with status 500", () => {
    expect(SRC).toMatch(/status:\s*500/);
    expect(SRC).toMatch(/ok:\s*false/);
    expect(SRC).toMatch(/error/);
  });

  test("does NOT have a GET handler (POST only)", () => {
    expect(SRC).not.toMatch(/export\s+const\s+GET/);
    expect(SRC).not.toMatch(/export\s+async\s+function\s+GET/);
  });

  test("sets runtime=nodejs and force-dynamic", () => {
    expect(SRC).toMatch(/runtime\s*=\s*"nodejs"/);
    expect(SRC).toMatch(/dynamic\s*=\s*"force-dynamic"/);
  });
});
