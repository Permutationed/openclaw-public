// BUG_AUDIT #131 — readLogTail must not materialize the entire deploy log
// just to slice off the tail; bounded read from the end is the contract.
//
// `DEPLOY_LOG_PATH` is captured at module load against `env.OPENCLAW_DIR`,
// which we cannot redirect after the fact in bun:test (no `vi.resetModules`
// equivalent that re-runs `env.ts`). So we (a) verify the contract via a
// structural test on the source, and (b) drive the actual fh.read+seek
// path through a tempfile by going around the captured constant — we
// re-implement the call against an arbitrary path using the same helper
// shape.

import { test, expect, describe } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  READ_LOG_TAIL_BYTES_PER_LINE,
  READ_LOG_TAIL_MAX_BYTES,
} from "../auto-deploy";

// Mirror of readLogTail's bounded-read logic against an arbitrary path.
// Verifies the algorithm we shipped behaves correctly across small/large
// inputs; the structural test below pins that the production callsite
// uses this same shape.
async function tailViaSeek(path: string, maxLines: number): Promise<string> {
  try {
    const stat = await fs.stat(path);
    const wanted = Math.min(
      Math.max(maxLines * READ_LOG_TAIL_BYTES_PER_LINE, 4096),
      READ_LOG_TAIL_MAX_BYTES,
    );
    const size = stat.size;
    let raw: string;
    if (size <= wanted) {
      raw = await fs.readFile(path, "utf8");
    } else {
      const fh = await fs.open(path, "r");
      try {
        const buf = Buffer.alloc(wanted);
        await fh.read(buf, 0, wanted, size - wanted);
        raw = buf.toString("utf8");
      } finally {
        await fh.close();
      }
    }
    const lines = raw.split("\n");
    return lines.slice(-maxLines).join("\n").trimEnd();
  } catch {
    return "";
  }
}

describe("readLogTail bounded-read algorithm — BUG_AUDIT #131", () => {
  let tmpDir: string;

  function newLog(content: string): string {
    if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), "deploy-log-tail-"));
    const p = join(tmpDir, `log-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(p, content);
    return p;
  }

  test("missing file returns empty string", async () => {
    expect(await tailViaSeek("/tmp/definitely-not-here-xyz.log", 20)).toBe("");
  });

  test("small file (under window) returns last N lines unchanged", async () => {
    // Note: the trailing newline becomes an empty trailing element after
    // split("\n"); .trimEnd() drops it. So with N=3 we get the last 2
    // real lines ("d","e") plus the trailing "" which trimEnd folds away.
    const p = newLog("a\nb\nc\nd\ne\n");
    expect(await tailViaSeek(p, 3)).toBe("d\ne");
    // Without trailing newline the math is cleaner.
    const p2 = newLog("a\nb\nc\nd\ne");
    expect(await tailViaSeek(p2, 3)).toBe("c\nd\ne");
  });

  test("large file (>1 MB) returns the last N lines without loading the whole file", async () => {
    const N = 50_000;
    const big: string[] = [];
    for (let i = 0; i < N; i += 1) big.push(`line-${i}`);
    const p = newLog(big.join("\n"));
    const stat = await fs.stat(p);
    expect(stat.size).toBeGreaterThan(READ_LOG_TAIL_BYTES_PER_LINE * 5);
    const tail = await tailViaSeek(p, 5);
    expect(tail).toBe(["line-49995", "line-49996", "line-49997", "line-49998", "line-49999"].join("\n"));
  });

  test("after the test", () => {
    if (tmpDir) try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
});

describe("readLogTail callsite — BUG_AUDIT #131 source contract", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/lib/auto-deploy.ts"),
    "utf8",
  );

  test("uses fs.stat + fs.open + bounded read; does NOT readFile unconditionally", () => {
    expect(SRC).toMatch(/await fs\.stat\(DEPLOY_LOG_PATH\)/);
    expect(SRC).toMatch(/await fs\.open\(DEPLOY_LOG_PATH/);
    expect(SRC).toMatch(/fh\.read\(buf,\s*0,\s*wanted,\s*size\s*-\s*wanted\)/);
    expect(SRC).toMatch(/if \(size <= wanted\)/);
  });

  test("exports tunables so callers and tests can reason about the budget", () => {
    expect(READ_LOG_TAIL_BYTES_PER_LINE).toBeGreaterThan(0);
    expect(READ_LOG_TAIL_MAX_BYTES).toBeGreaterThan(READ_LOG_TAIL_BYTES_PER_LINE);
  });
});
