import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("api/x-likes/run compatibility aliases", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/x-likes/run/route.ts"),
    "utf8",
  );

  test("accepts workflow legacy action names", () => {
    expect(SRC).toMatch(/action === "scrape"[\s\S]*return "poll-likes"/);
    expect(SRC).toMatch(/action === "generate"[\s\S]*return "generate-drafts"/);
  });

  test("keeps CLI-friendly summary fields at the top level", () => {
    expect(SRC).toMatch(/imported:\s*result\.data\?\.imported\s*\?\?\s*0/);
    expect(SRC).toMatch(/scraped:\s*result\.data\?\.scraped\s*\?\?\s*0/);
    expect(SRC).toMatch(/generated:\s*result\.data\?\.kept\s*\?\?\s*0/);
  });
});
