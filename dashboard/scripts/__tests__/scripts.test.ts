import { test, expect, describe } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

describe("dashboard/scripts/ shell-script syntax (bash -n)", () => {
  const scriptsDir = join(import.meta.dir, "..");
  const shellFiles = readdirSync(scriptsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith(".sh"))
    .map((ent) => ent.name);

  // Also check smoke scripts in this dir.
  const smokeFiles = readdirSync(import.meta.dir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith(".sh"))
    .map((ent) => join(import.meta.dir, ent.name));

  test("at least one .sh file exists to check", () => {
    expect(shellFiles.length + smokeFiles.length).toBeGreaterThan(0);
  });

  for (const name of shellFiles) {
    test(`bash -n ${name}`, () => {
      execFileSync("bash", ["-n", join(scriptsDir, name)], { stdio: "pipe" });
    });
  }

  for (const path of smokeFiles) {
    const name = path.split("/").pop()!;
    test(`bash -n __tests__/${name}`, () => {
      execFileSync("bash", ["-n", path], { stdio: "pipe" });
    });
  }
});
