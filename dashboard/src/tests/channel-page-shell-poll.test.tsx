import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * The bookkeeping that prevents a slow tick N response from clobbering the
 * tick N+1 result now lives in `useAbortablePoll`. The shell delegates to
 * that hook for each of its 3 pollers (pacer, queue, worker). Behavior
 * still pinned by the seqRef simulation test below.
 */
describe("ChannelPageShell pollers delegate seq+abort to useAbortablePoll", () => {
  const SRC = readFileSync(
    new URL(
      "../components/channels/ChannelPageShell.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const HOOK = readFileSync(
    new URL(
      "../hooks/useAbortablePoll.ts",
      import.meta.url,
    ),
    "utf8",
  );

  test("source: shell imports useAbortablePoll and uses it for each loader", () => {
    expect(SRC).toMatch(/import\s*\{\s*useAbortablePoll\s*\}\s*from\s*"@\/hooks\/useAbortablePoll"/);
    // Three pollers from the original code (pacer / queue / worker) plus the inbox poller all use the hook.
    const calls = SRC.match(/useAbortablePoll</g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  test("hook: useAbortablePoll bumps a seq counter and compares before writing", () => {
    expect(HOOK).toMatch(/seqRef\s*=\s*React\.useRef\(0\)/);
    expect(HOOK).toMatch(/\+\+seqRef\.current/);
    expect(HOOK).toMatch(/seq\s*!==\s*seqRef\.current/);
  });

  test("hook: useAbortablePoll aborts in-flight controller and tracks mount", () => {
    expect(HOOK).toMatch(/ctrlRef\.current\?\.abort\(\)/);
    expect(HOOK).toMatch(/mountedRef/);
  });
});

/**
 * Behavioral check: simulate two overlapping loadQueue calls (tick N is
 * slow, tick N+1 lands first) and confirm only the freshest setState wins.
 * We replicate the production seqRef pattern in a tiny test harness; this
 * is the exact mechanism the source guard above pins to.
 */
describe("seqRef guards prevent late responses from clobbering fresh state", () => {
  test("late response from a stale tick is discarded", async () => {
    const seqRef = { current: 0 };
    const writes: string[] = [];

    async function load(label: string, delayMs: number) {
      const seq = ++seqRef.current;
      await new Promise((r) => setTimeout(r, delayMs));
      if (seq !== seqRef.current) return;
      writes.push(label);
    }

    // Slow tick fires first, fast tick fires immediately after, then we wait.
    const slow = load("slow", 30);
    const fast = load("fast", 5);
    await Promise.all([slow, fast]);
    expect(writes).toEqual(["fast"]);
  });
});
