import { test, expect, describe } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock, atomicWrite, atomicWriteJson, withOsFileLock, appendJsonlLine } from "../file-lock";

describe("withFileLock", () => {
  test("serializes concurrent operations on the same path", async () => {
    const events: string[] = [];
    const path = "test-lock-1";

    const slow = async (label: string, ms: number) => {
      events.push(`${label}-start`);
      await new Promise((r) => setTimeout(r, ms));
      events.push(`${label}-end`);
      return label;
    };

    const a = withFileLock(path, () => slow("a", 50));
    const b = withFileLock(path, () => slow("b", 10));
    const c = withFileLock(path, () => slow("c", 10));

    await Promise.all([a, b, c]);
    // a-end must come before b-start; b-end before c-start.
    expect(events.indexOf("a-end")).toBeLessThan(events.indexOf("b-start"));
    expect(events.indexOf("b-end")).toBeLessThan(events.indexOf("c-start"));
  });

  test("different paths run in parallel", async () => {
    const start = Date.now();
    await Promise.all([
      withFileLock("path-x", () => new Promise<void>((r) => setTimeout(r, 50))),
      withFileLock("path-y", () => new Promise<void>((r) => setTimeout(r, 50))),
    ]);
    expect(Date.now() - start).toBeLessThan(120);
  });

  test("propagates the body return value", async () => {
    const result = await withFileLock("path-z", async () => 42);
    expect(result).toBe(42);
  });

  test("releases lock on body throw", async () => {
    const path = "path-throw";
    await expect(
      withFileLock(path, async () => { throw new Error("boom"); }),
    ).rejects.toThrow("boom");
    // Next acquirer should still proceed.
    const out = await withFileLock(path, async () => "ok");
    expect(out).toBe("ok");
  });

  test("cleanup deletes map entries — no leak across many unique paths", async () => {
    // With the leak the map grew unbounded; hard signal isn't directly
    // available without exposing internals, but 2000 unique-path locks
    // completing under a tight budget is a reasonable proxy.
    const start = Date.now();
    const tasks = Array.from({ length: 2000 }, (_, i) =>
      withFileLock(`leak-test-${i}`, async () => i),
    );
    const results = await Promise.all(tasks);
    expect(results).toHaveLength(2000);
    expect(results[1999]).toBe(1999);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

describe("withOsFileLock", () => {
  // Poll until the lockfile materializes (or budget expires). A single
  // `setImmediate` yield is not enough on a loaded test runner — the
  // first acquire's filesystem write may not have flushed before the
  // second acquire runs, causing the ordering check to fail. Polling
  // gives the OS lock a deterministic synchronisation point.
  async function waitForLockfile(path: string, budgetMs = 1000): Promise<void> {
    const lockPath = `${path}.lock`;
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      try {
        await fs.access(lockPath);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 5));
      }
    }
  }

  test("serializes across explicit calls (a starts before b)", async () => {
    const path = join(
      tmpdir(),
      `os-lock-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const events: string[] = [];
    const slow = (label: string, ms: number) => async () => {
      events.push(`${label}-start`);
      await new Promise((r) => setTimeout(r, ms));
      events.push(`${label}-end`);
    };
    // Start 'a' first; wait for the lockfile to actually exist before
    // scheduling 'b', so the ordering check is deterministic under load.
    const aP = withOsFileLock(path, slow("a", 100));
    await waitForLockfile(path);
    const bP = withOsFileLock(path, slow("b", 10));
    await Promise.all([aP, bP]);
    expect(events.indexOf("a-end")).toBeLessThan(events.indexOf("b-start"));
    // Lockfile should be cleaned up.
    await expect(fs.access(`${path}.lock`)).rejects.toThrow();
  });

  test("times out on a stuck holder", async () => {
    const path = join(
      tmpdir(),
      `os-lock-timeout-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    // Holder runs long enough that loaded CI workers reliably observe the
    // lock before the second acquire's budget expires.
    const longHolder = withOsFileLock(path, async () => {
      await new Promise((r) => setTimeout(r, 1500));
    });
    await waitForLockfile(path);
    await expect(
      withOsFileLock(path, async () => "x", { timeoutMs: 100 }),
    ).rejects.toThrow(/timed out/);
    await longHolder;
  });

  test("releases lock when body throws", async () => {
    const path = join(
      tmpdir(),
      `os-lock-throw-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await expect(
      withOsFileLock(path, async () => { throw new Error("boom"); }),
    ).rejects.toThrow("boom");
    // Next acquire should succeed immediately.
    const got = await withOsFileLock(path, async () => "ok");
    expect(got).toBe("ok");
  });

  /** SIGKILL'd holder leaves orphan lockfile; ESRCH probe reclaims it so the next acquirer doesn't wait timeoutMs. */
  test("reclaims stale lockfile when the recorded pid is no longer alive", async () => {
    const path = join(
      tmpdir(),
      `os-lock-stale-pid-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const lockPath = `${path}.lock`;
    // Find a pid that is GUARANTEED not to exist. Spawn a quick child that
    // exits, then use its (now-dead) pid.
    const { spawnSync } = await import("node:child_process");
    const probe = spawnSync("/bin/sh", ["-c", "echo $$"]);
    const deadPid = Number(probe.stdout.toString().trim());
    expect(Number.isFinite(deadPid)).toBe(true);
    expect(deadPid).toBeGreaterThan(0);
    // Belt-and-braces: confirm the child is gone.
    let alive = true;
    try { process.kill(deadPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);

    // Plant the orphan lockfile manually.
    await fs.writeFile(lockPath, `${deadPid}\n`, "utf8");

    // The acquire MUST succeed within a tight budget — well under the
    // default 5s timeout. Pre-fix this would spin for the full timeout
    // and throw.
    const t0 = Date.now();
    const got = await withOsFileLock(path, async () => "reclaimed", { timeoutMs: 1_000 });
    expect(got).toBe("reclaimed");
    expect(Date.now() - t0).toBeLessThan(500);
    // Lockfile gone post-release.
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  test("does NOT reclaim a lockfile held by the current process pid (same-pid escape)", async () => {
    // Same-pid lockfile must NOT be reclaimed — that would let two in-process
    // callers crash through the OS lock. The JS-level withFileLock is the
    // correct serializer for same-process callers.
    const path = join(
      tmpdir(),
      `os-lock-samepid-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const lockPath = `${path}.lock`;
    await fs.writeFile(lockPath, `${process.pid}\n`, "utf8");
    await expect(
      withOsFileLock(path, async () => "no", { timeoutMs: 100 }),
    ).rejects.toThrow(/timed out/);
    // Cleanup so the next test isn't polluted.
    try { await fs.unlink(lockPath); } catch {}
  });

  test("reclaims a lockfile with a malformed pid record after the mtime grace window", async () => {
    // Lockfile present but no parseable pid AND mtime < 5min: should NOT
    // reclaim immediately; should time out under a tight budget. (We can't
    // easily fast-forward time, so this is the negative half of the mtime
    // gate.)
    const path = join(
      tmpdir(),
      `os-lock-malformed-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const lockPath = `${path}.lock`;
    await fs.writeFile(lockPath, "not-a-pid\n", "utf8");
    await expect(
      withOsFileLock(path, async () => "no", { timeoutMs: 150 }),
    ).rejects.toThrow(/timed out/);
    try { await fs.unlink(lockPath); } catch {}
  });
});

describe("atomicWrite + atomicWriteJson", () => {
  test("writes file content atomically", async () => {
    const path = join(tmpdir(), `atomic-${Date.now()}.txt`);
    await atomicWrite(path, "hello");
    const got = await fs.readFile(path, "utf8");
    expect(got).toBe("hello");
    await fs.unlink(path);
  });

  test("atomicWriteJson serializes object", async () => {
    const path = join(tmpdir(), `atomic-${Date.now()}.json`);
    await atomicWriteJson(path, { active: true, n: 5 });
    const got = JSON.parse(await fs.readFile(path, "utf8"));
    expect(got).toEqual({ active: true, n: 5 });
    await fs.unlink(path);
  });

  test("creates parent directory if missing", async () => {
    const path = join(tmpdir(), `atomic-deep-${Date.now()}`, "nested", "x.json");
    await atomicWriteJson(path, { ok: 1 });
    const got = JSON.parse(await fs.readFile(path, "utf8"));
    expect(got).toEqual({ ok: 1 });
    await fs.rm(join(tmpdir(), `atomic-deep-${Date.now()}`).replace(/-\d+$/, ""), { recursive: true, force: true }).catch(() => {});
  });

  test("does not leave temp file on success", async () => {
    const path = join(tmpdir(), `atomic-clean-${Date.now()}.txt`);
    await atomicWrite(path, "x");
    const dir = await fs.readdir(tmpdir());
    const tmpsForFile = dir.filter((n) => n.startsWith(`atomic-clean-`) && n.endsWith(".tmp"));
    expect(tmpsForFile.length).toBe(0);
    await fs.unlink(path);
  });
});

describe("appendJsonlLine — used by gbrain retry log + memory-audit history", () => {
  test("emits exactly one line per object — no torn lines under concurrent appends", async () => {
    // Concurrent appends to the same path must serialize through withFileLock
    // so no caller's bytes interleave with another's. We verify by asserting
    // each output line parses as valid JSON and round-trips to the input.
    const path = join(
      tmpdir(),
      `appendjsonl-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    const N = 50;
    const inputs = Array.from({ length: N }, (_, i) => ({
      id: i,
      // Pad payload so any byte-level interleave would be visible.
      pad: "x".repeat(64),
    }));
    await Promise.all(inputs.map((obj) => appendJsonlLine(path, obj)));

    const raw = await fs.readFile(path, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(N);
    const parsed = lines.map((l) => JSON.parse(l) as { id: number; pad: string });
    // Every input id must appear exactly once.
    const ids = new Set(parsed.map((p) => p.id));
    expect(ids.size).toBe(N);
    // No torn payloads — the pad must be exactly 64 'x' chars on every line.
    for (const p of parsed) expect(p.pad).toBe("x".repeat(64));
    await fs.unlink(path);
  });

  test("acquires the per-path lock before appending (witness via in-flight lock)", async () => {
    // Hold the per-path lock manually; appendJsonlLine MUST wait for our
    // release before writing. If it didn't acquire the lock, the file would
    // already contain bytes when we check.
    const path = join(
      tmpdir(),
      `appendjsonl-locked-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const holder = withFileLock(path, async () => { await held; });
    await new Promise((r) => setImmediate(r));

    // Kick off the append; it should block until we release.
    const appendP = appendJsonlLine(path, { id: 1 });
    // Give the append a generous slice to race ahead — if it ignored the
    // lock it would have written by now.
    await new Promise((r) => setTimeout(r, 30));
    let pre = "";
    try { pre = await fs.readFile(path, "utf8"); } catch { /* ENOENT ok */ }
    expect(pre).toBe("");

    release();
    await holder;
    await appendP;
    const post = await fs.readFile(path, "utf8");
    expect(JSON.parse(post.trim())).toEqual({ id: 1 });
    await fs.unlink(path);
  });
});
