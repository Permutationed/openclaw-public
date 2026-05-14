import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("api/capture compatibility", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/capture/route.ts"),
    "utf8",
  );

  test("accepts the workflow smoke body", () => {
    expect(SRC).toMatch(/kind\?: unknown/);
    expect(SRC).toMatch(/payload\?: unknown/);
    expect(SRC).toMatch(/typeof body\.kind === "string"/);
  });

  test("keeps text as the primary capture field", () => {
    expect(SRC).toMatch(/typeof body\.text === "string" \? body\.text : legacyText/);
  });

  test("also writes to the dashboard audit timeline", () => {
    expect(SRC).toMatch(/appendEvent/);
    // D-87: caller-supplied kind is captured into requestedKind, then perm.*
    // is coerced away. The original "string ? body.kind : 'capture'" pattern
    // now lives on the requestedKind line.
    expect(SRC).toMatch(/typeof body\.kind === "string" \? body\.kind : "capture"/);
    expect(SRC).toMatch(/function auditActor\(actor: Actor\): AuditActor/);
  });
});
