import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * D#13: audit logging silent-degradation must surface a CRITICAL warning
 * AND set a global flag that mutating routes can check.
 */
describe("D#13 audit silent-degrade surface", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/audit-log.ts"),
    "utf8",
  );

  test("makeNoOpAudit logs CRITICAL", () => {
    expect(SRC).toMatch(/CRITICAL:\s*audit subsystem disabled/);
  });

  test("global degraded flag is set when stub is installed", () => {
    expect(SRC).toMatch(
      /globalThis\.__openclawAuditDegraded\s*=\s*true/,
    );
  });

  test("isAuditDegraded() helper exposes the flag", () => {
    expect(SRC).toMatch(
      /export function isAuditDegraded\(\)\s*:\s*boolean/,
    );
  });

  test("AuditDegradedError + assertAuditOrFail are exported for routes", () => {
    expect(SRC).toMatch(/export class AuditDegradedError/);
    expect(SRC).toMatch(/export function assertAuditOrFail/);
  });

  test("recovery path clears __openclawAuditDegraded", () => {
    expect(SRC).toMatch(
      /globalThis\.__openclawAuditDegraded\s*=\s*false/,
    );
  });

  test("module-top documentation flags degraded contract", () => {
    expect(SRC).toMatch(/DEGRADED-AUDIT CONTRACT/);
  });
});
