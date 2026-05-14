import { test, expect, describe, beforeEach } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempHome: string;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "pacer-enqueue-many-"));
  process.env.HOME = tempHome;
  delete require.cache[require.resolve("../queue")];
});

describe("enqueueManyIfNew", () => {
  test("inserts only items whose sourceRef isn't already in queue or sent", async () => {
    const { enqueueManyIfNew, readQueue } = await import("../queue");
    const out = await enqueueManyIfNew("email", [
      { recipient: "a@x.com", body: "a", sourceRef: "lead:a" },
      { recipient: "b@x.com", body: "b", sourceRef: "lead:b" },
    ]);
    expect(out.filter((r) => r !== null)).toHaveLength(2);
    expect(readQueue("email")).toHaveLength(2);

    // Re-call with overlap → only the new one lands.
    const second = await enqueueManyIfNew("email", [
      { recipient: "a@x.com", body: "a", sourceRef: "lead:a" }, // dup
      { recipient: "c@x.com", body: "c", sourceRef: "lead:c" }, // new
    ]);
    expect(second[0]).toBeNull();
    expect(second[1]).not.toBeNull();
    const refs = readQueue("email").map((i) => i.sourceRef).sort();
    expect(refs).toEqual(["lead:a", "lead:b", "lead:c"]);
  });

  test("dedupe within a single batch — duplicate sourceRefs in the input only insert once", async () => {
    const { enqueueManyIfNew, readQueue } = await import("../queue");
    const out = await enqueueManyIfNew("email", [
      { recipient: "a@x.com", body: "a", sourceRef: "lead:dup" },
      { recipient: "a@x.com", body: "a", sourceRef: "lead:dup" },
      { recipient: "a@x.com", body: "a", sourceRef: "lead:dup" },
    ]);
    expect(out[0]).not.toBeNull();
    expect(out[1]).toBeNull();
    expect(out[2]).toBeNull();
    expect(readQueue("email")).toHaveLength(1);
  });

  test("perf: 200 candidates × 1000 already-sent items completes in <250ms", async () => {
    const { enqueueManyIfNew, readQueue, channelDir, sentFilePath } = await import(
      "../queue"
    );
    // Pre-seed 1000 sent items via direct file write so we don't pay the
    // per-call lock overhead during setup.
    const dir = channelDir("email");
    mkdirSync(dir, { recursive: true });
    let buf = "";
    for (let i = 0; i < 1000; i++) {
      buf +=
        JSON.stringify({
          id: `sent-${i}`,
          recipient: "x@x.com",
          body: "x",
          vendor: "outlook-applescript",
          status: "sent",
          createdAt: new Date().toISOString(),
          sourceRef: `lead:sent-${i}`,
        }) + "\n";
    }
    appendFileSync(sentFilePath("email"), buf, "utf8");

    const inputs = Array.from({ length: 200 }, (_, i) => ({
      recipient: `r${i}@x.com`,
      body: `b${i}`,
      sourceRef: `lead:new-${i}`,
    }));
    const t0 = performance.now();
    const out = await enqueueManyIfNew("email", inputs);
    const elapsed = performance.now() - t0;
    expect(out.filter((r) => r !== null)).toHaveLength(200);
    expect(readQueue("email")).toHaveLength(200);
    // Generous bound — locally <30ms; the prior O(N*M) version was multi-second.
    expect(elapsed).toBeLessThan(250);
  });

  test("empty input returns empty result and writes nothing", async () => {
    const { enqueueManyIfNew, readQueue } = await import("../queue");
    const out = await enqueueManyIfNew("email", []);
    expect(out).toEqual([]);
    expect(readQueue("email")).toHaveLength(0);
  });
});
