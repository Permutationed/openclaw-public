import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { campaignDir } from "@/lib/campaigns/targets";
import {
  awaitStopped,
  loadSentSet,
  stopDrip,
  __computeRunTickThrowBackoffMs,
  __testRunner,
} from "../runner";
import { senderLockFile } from "../sender-lock";

const SLUG = "test-runner-bug7";
const dir = campaignDir(SLUG);
const sentLog = join(dir, "sent.log");

async function clean() {
  try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
}

describe("loadSentSet (BUG #1 critical — dry-run dedupe)", () => {
  beforeEach(async () => {
    await clean();
    await fs.mkdir(dir, { recursive: true });
  });
  afterEach(clean);

  test("BUG #1: dry-run entries are included by default — opts.includeDryRun is now ignored", async () => {
    const lines = [
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/dryperson", ok: true, dryRun: true, ts: "2026-01-01" }),
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/realperson", ok: true, ts: "2026-01-02" }),
    ].join("\n") + "\n";
    await fs.writeFile(sentLog, lines, "utf8");

    // loadSentSet must include dry-run rows so they aren't re-targeted on a real run after restart.
    const set = await loadSentSet(SLUG);
    expect(set.has("https://www.linkedin.com/in/dryperson")).toBe(true);
    expect(set.has("https://www.linkedin.com/in/realperson")).toBe(true);
  });

  test("failed sends (ok:false) are still excluded — they can be retried", async () => {
    const lines = [
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/failed", ok: false, ts: "2026-01-01" }),
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/sent", ok: true, ts: "2026-01-02" }),
    ].join("\n") + "\n";
    await fs.writeFile(sentLog, lines, "utf8");

    const set = await loadSentSet(SLUG);
    expect(set.has("https://www.linkedin.com/in/failed")).toBe(false);
    expect(set.has("https://www.linkedin.com/in/sent")).toBe(true);
  });

  test("missing sent.log returns empty set", async () => {
    await fs.rm(sentLog, { force: true });
    const set = await loadSentSet(SLUG);
    expect(set.size).toBe(0);
  });

  test("malformed JSONL line is skipped without crashing (BUG #21 collateral)", async () => {
    const lines = [
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/a", ok: true, ts: "x" }),
      "{ not valid json",
      JSON.stringify({ profileUrl: "https://www.linkedin.com/in/b", ok: true, ts: "y" }),
    ].join("\n") + "\n";
    await fs.writeFile(sentLog, lines, "utf8");
    const set = await loadSentSet(SLUG);
    expect(set.size).toBe(2);
  });
});

/** Backoff must escalate with consecutive runTick throws, not cumulative per-target errorsInRun. */
describe("runTick exception backoff is keyed off consecutive throws", () => {
  const SLUG_BACKOFF = "test-runner-backoff";
  beforeEach(() => __testRunner.removeEntry(SLUG_BACKOFF));
  afterEach(() => __testRunner.removeEntry(SLUG_BACKOFF));

  test("after 30 per-target errorsInRun, the FIRST runTick throw still backs off ~60s, not 30min", () => {
    const ent = __testRunner.installSyntheticEntry(SLUG_BACKOFF);
    // Simulate a long, healthy campaign: 30 routine per-target connect
    // failures (the same accumulator tryNext bumps on every "out of network",
    // "already pending", soft-block-detected outcome).
    ent.status.errorsInRun = 30;
    ent.runTickThrowCount = 0;
    // Now the very first infrastructure throw lands.
    ent.runTickThrowCount += 1;
    const backoff = __computeRunTickThrowBackoffMs(ent.runTickThrowCount);
    // The fix: backoff is 60s × consecutive THROWS (1) = 60_000ms.
    // The buggy old formula would have been
    //   Math.min(30 * 60_000, 60_000 * Math.max(1, ent.status.errorsInRun))
    //   = Math.min(1_800_000, 60_000 * 30)
    //   = 1_800_000 (the 30-min cap).
    expect(backoff).toBe(60_000);
    expect(backoff).toBeLessThan(30 * 60_000);
  });

  test("consecutive runTick throws ramp linearly: 1×60s, 2×60s, 3×60s, capped at 30min", () => {
    expect(__computeRunTickThrowBackoffMs(1)).toBe(60_000);
    expect(__computeRunTickThrowBackoffMs(2)).toBe(120_000);
    expect(__computeRunTickThrowBackoffMs(5)).toBe(5 * 60_000);
    expect(__computeRunTickThrowBackoffMs(30)).toBe(30 * 60_000);
    expect(__computeRunTickThrowBackoffMs(31)).toBe(30 * 60_000); // cap
    expect(__computeRunTickThrowBackoffMs(0)).toBe(60_000); // at-least-one floor
  });

  test("source guard: scheduleNextTick uses ent.runTickThrowCount, not ent.status.errorsInRun, for backoff", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../runner.ts", import.meta.url),
      "utf8",
    );
    // The backoff math must reference runTickThrowCount.
    expect(src).toMatch(
      /scheduleNextTick[\s\S]*?60_000\s*\*\s*Math\.max\(1,\s*ent\.runTickThrowCount\)/,
    );
    // And the buggy old formula must NOT live anywhere in scheduleNextTick.
    const schedSlice = src.slice(
      src.indexOf("function scheduleNextTick"),
      src.indexOf("async function runTick"),
    );
    expect(schedSlice).not.toMatch(/60_000\s*\*\s*Math\.max\(1,\s*ent\.status\.errorsInRun\)/);
  });
});

/**
 * BUG-A-39 (critical): stopDrip must hold the sender lock until the
 * in-flight tick (runLinkedInConnectPw + result write) has fully settled.
 * Releasing it on the next tick of the event loop allowed a sibling sender
 * to acquire the lock while the first send was still verifying / writing
 * sent.log — risking double-sends and sent.log corruption.
 */
describe("BUG-A-39: stopDrip holds the sender lock until in-flight tick settles", () => {
  const SLUG_STOP = "test-runner-stop-a39";
  const lockFile = senderLockFile(SLUG_STOP);

  beforeEach(() => __testRunner.removeEntry(SLUG_STOP));
  afterEach(async () => {
    __testRunner.removeEntry(SLUG_STOP);
    try { await fs.unlink(lockFile); } catch { /* may not exist */ }
    try { await fs.rm(campaignDir(SLUG_STOP), { recursive: true, force: true }); } catch {}
  });

  test("stopDrip transitions to 'stopping' immediately and only releases lock after inFlightTick resolves", async () => {
    const ent = __testRunner.installSyntheticEntry(SLUG_STOP);
    // Acquire the real sender lock (mimics startDrip having taken it).
    await fs.mkdir(campaignDir(SLUG_STOP), { recursive: true });
    const { acquireSenderLockSync } = await import("../sender-lock");
    const lr = acquireSenderLockSync(SLUG_STOP);
    expect(lr.ok).toBe(true);
    expect(existsSync(lockFile)).toBe(true);

    // Simulate an in-flight runTick: a promise that resolves only when we
    // explicitly let it. This stands in for `runLinkedInConnectPw` still
    // verifying / writing sent.log after the irreversible Send click.
    let resolveTick!: () => void;
    const tickPromise = new Promise<void>((r) => { resolveTick = r; });
    ent.inFlightTick = tickPromise;

    // Operator clicks Pause — stopDrip flips state to "stopping" and
    // schedules finalize. The lock MUST still be held at this point.
    const status = stopDrip(SLUG_STOP);
    expect(status.state).toBe("stopping");
    // Yield a microtask so the finalize() async function runs up to its
    // first `await` — it should be parked waiting on inFlightTick.
    await Promise.resolve();
    await Promise.resolve();
    expect(existsSync(lockFile)).toBe(true);

    // Now the in-flight tick (e.g. sent.log write) finishes.
    resolveTick();
    const stoppedPromise = awaitStopped(SLUG_STOP);
    expect(stoppedPromise).not.toBeNull();
    await stoppedPromise!;

    // Lock must now be released.
    expect(existsSync(lockFile)).toBe(false);
  });

  test("stopDrip with no in-flight tick still releases the lock asynchronously", async () => {
    __testRunner.installSyntheticEntry(SLUG_STOP);
    await fs.mkdir(campaignDir(SLUG_STOP), { recursive: true });
    const { acquireSenderLockSync } = await import("../sender-lock");
    const lr = acquireSenderLockSync(SLUG_STOP);
    expect(lr.ok).toBe(true);

    const status = stopDrip(SLUG_STOP);
    expect(status.state).toBe("stopping");
    const stoppedPromise = awaitStopped(SLUG_STOP);
    expect(stoppedPromise).not.toBeNull();
    await stoppedPromise!;

    expect(existsSync(lockFile)).toBe(false);
  });

  test("stopDrip is idempotent — second call while already stopping returns the same status without re-scheduling", async () => {
    const ent = __testRunner.installSyntheticEntry(SLUG_STOP);
    await fs.mkdir(campaignDir(SLUG_STOP), { recursive: true });
    const { acquireSenderLockSync } = await import("../sender-lock");
    expect(acquireSenderLockSync(SLUG_STOP).ok).toBe(true);

    let resolveTick!: () => void;
    ent.inFlightTick = new Promise<void>((r) => { resolveTick = r; });

    const s1 = stopDrip(SLUG_STOP);
    const p1 = awaitStopped(SLUG_STOP);
    const s2 = stopDrip(SLUG_STOP);
    const p2 = awaitStopped(SLUG_STOP);
    // Second call returns the same stopping status and SAME in-flight
    // finalizer promise (no double-finalize).
    expect(s1.state).toBe("stopping");
    expect(s2.state).toBe("stopping");
    expect(p1).toBe(p2);

    resolveTick();
    await p1!;
    expect(existsSync(lockFile)).toBe(false);
  });
});

describe("CLI sender cleanup", () => {
  test("send-linkedin exits even if Chromium cleanup hangs", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(process.cwd(), "scripts/send-linkedin.ts"), "utf8");

    expect(src).toContain('withTimeout(closeContext(true), "LinkedIn context close", 10_000)');
    expect(src).toMatch(/run\(\)\s*\.\s*then\(\(\)\s*=>\s*process\.exit\(0\)\)/);
  });
});

describe("Current Outgoing state wiring", () => {
  test("dashboard and CLI senders record successful invites as pending", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const runnerSrc = readFileSync(
      join(process.cwd(), "src/lib/linkedin-bot/runner.ts"),
      "utf8",
    );
    const cliSrc = readFileSync(join(process.cwd(), "scripts/send-linkedin.ts"), "utf8");

    expect(runnerSrc).toContain("recordPendingInvite({");
    expect(cliSrc).toContain("recordPendingInvite({");
  });
});
