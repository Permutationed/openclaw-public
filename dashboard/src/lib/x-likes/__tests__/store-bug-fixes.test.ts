import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/x-likes/store.ts"),
  "utf8",
);

describe("BUG_AUDIT #122: x-likes dedupe uses OS file lock", () => {
  test("withOsFileLock is imported", () => {
    expect(SRC).toMatch(/import\s*\{\s*withOsFileLock\s*\}/);
  });

  test("appendNewLikes wraps the read-dedupe-append in withOsFileLock", () => {
    // Match the appendNewLikes body containing both the in-process
    // mutex AND withOsFileLock.
    const bodyMatch = SRC.match(
      /export async function appendNewLikes[\s\S]*?\n\}/,
    );
    expect(bodyMatch).not.toBeNull();
    expect(bodyMatch![0]).toMatch(/withOsFileLock/);
    expect(bodyMatch![0]).toMatch(/withLock/);
    expect(bodyMatch![0]).toMatch(/timeoutMs:/);
  });

  test("addKbEntry wraps the read-dedupe-append in withOsFileLock", () => {
    const bodyMatch = SRC.match(
      /export async function addKbEntry[\s\S]*?\n\}/,
    );
    expect(bodyMatch).not.toBeNull();
    expect(bodyMatch![0]).toMatch(/withOsFileLock/);
  });

  test("addKbEntries (bulk) wraps the read-dedupe-append in withOsFileLock", () => {
    const bodyMatch = SRC.match(
      /export async function addKbEntries[\s\S]*?\n\}/,
    );
    expect(bodyMatch).not.toBeNull();
    expect(bodyMatch![0]).toMatch(/withOsFileLock/);
  });
});
