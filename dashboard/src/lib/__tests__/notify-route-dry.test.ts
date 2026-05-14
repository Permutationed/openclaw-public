import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("api/notify dry mode", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/notify/route.ts"),
    "utf8",
  );

  test("accepts dry mode before vendor validation", () => {
    expect(SRC).toMatch(/dry\?: boolean/);
    expect(SRC).toMatch(/if \(body\.dry === true\)/);
    expect(SRC).toMatch(/delivered:\s*false/);
    expect(SRC.indexOf("if (body.dry === true)")).toBeLessThan(
      SRC.indexOf("if (channel === \"telegram\")"),
    );
  });
});
