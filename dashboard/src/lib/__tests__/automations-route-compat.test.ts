import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("api/flows/automations compatibility", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/flows/automations/route.ts"),
    "utf8",
  );

  test("accepts the workflow toggle body", () => {
    expect(SRC).toMatch(/enabled\?: boolean/);
    expect(SRC).toMatch(/body\.action === undefined && typeof body\.enabled === "boolean"/);
    expect(SRC).toMatch(/enabled:\s*body\.enabled/);
  });

  test("returns the updated flow entry", () => {
    expect(SRC).toMatch(/installed:\s*Boolean\(entry\)/);
    expect(SRC).toMatch(/lastRunAt:\s*entry\?\.lastRunAt/);
  });
});
