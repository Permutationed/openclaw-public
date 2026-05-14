import { test, expect, describe, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempHome: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "pacer-csv-"));
  process.env.HOME = tempHome;
  delete require.cache[require.resolve("@/lib/env")];
  delete require.cache[require.resolve("../settings")];
  delete require.cache[require.resolve("../queue")];
  delete require.cache[require.resolve("../sources/csv")];
});

describe("csv source adapter", () => {
  test("imports email rows into the email queue", async () => {
    const { importCsv } = await import("../sources/csv");
    const { readQueue } = await import("../queue");
    const csv = [
      "name,profile_url,email,first_message",
      "Alice,,alice@example.com,Hi Alice",
      "Bob,,bob@example.com,Hi Bob",
    ].join("\n");
    const result = await importCsv("email", csv);
    expect(result.totalRows).toBe(2);
    expect(result.enqueued).toBe(2);
    const queue = readQueue("email");
    expect(queue).toHaveLength(2);
    expect(queue[0].recipient).toBe("alice@example.com");
    expect(queue[0].body).toBe("Hi Alice");
  });

  test("re-importing the same CSV is idempotent", async () => {
    const { importCsv } = await import("../sources/csv");
    const { readQueue } = await import("../queue");
    const csv = "name,profile_url,email,first_message\nAlice,,alice@example.com,Hi";
    await importCsv("email", csv);
    const second = await importCsv("email", csv);
    expect(second.enqueued).toBe(0);
    expect(second.skipped).toBe(1);
    expect(readQueue("email")).toHaveLength(1);
  });

  test("linkedin rows use profile_url as recipient", async () => {
    const { importCsv } = await import("../sources/csv");
    const { readQueue } = await import("../queue");
    const csv = [
      "name,profile_url,email,first_message",
      "Carol,https://linkedin.com/in/carol,carol@x.com,Hello",
    ].join("\n");
    await importCsv("linkedin", csv);
    const queue = readQueue("linkedin");
    expect(queue[0].recipient).toBe("https://linkedin.com/in/carol");
  });

  test("skips rows without a usable recipient", async () => {
    const { importCsv } = await import("../sources/csv");
    const csv = "name,profile_url,email,first_message\nAlice,,,Hi";
    const result = await importCsv("email", csv);
    expect(result.skipped).toBe(1);
    expect(result.enqueued).toBe(0);
  });
});
