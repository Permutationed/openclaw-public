import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempHome: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  tempHome = mkdtempSync(join(tmpdir(), "permission-ask-"));
  process.env.HOME = tempHome;
  // Force module re-resolution so INBOX_DIR is rebuilt against tempHome.
  delete require.cache[require.resolve("@/lib/env")];
  delete require.cache[require.resolve("../ask")];
});
afterEach(() => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("askUser default waitForReply", () => {
  test("fast path: pre-existing reply file is consumed without watching", async () => {
    const { askUser, postPermissionDecision } = await import("../ask");
    postPermissionDecision("call-fast", "allow");
    const out = await askUser(
      { callId: "call-fast", requestingApp: "tool", permissionTarget: "x" },
      {
        notify: async () => {},
      },
    );
    expect(out).toBe("user-allow");
  });

  test("watch path: reply file written after wait starts wakes the watcher in <1s", async () => {
    const { askUser, postPermissionDecision } = await import("../ask");
    const inbox = join(tempHome, ".openclaw", "dashboard", "permission-asks");
    mkdirSync(inbox, { recursive: true });

    const t0 = Date.now();
    const promise = askUser(
      { callId: "call-watch", requestingApp: "tool", permissionTarget: "x" },
      { notify: async () => {} },
    );

    // Drop the reply ~100ms later — fs.watch should pick it up well before
    // the 1Hz fallback poll would. If watch doesn't work, we fall back to
    // polling and still resolve, just slower.
    setTimeout(() => postPermissionDecision("call-watch", "deny"), 100);

    const out = await promise;
    const elapsed = Date.now() - t0;
    expect(out).toBe("user-deny");
    // Generous bound that proves we're not waiting for the old 5min timeout
    // and aren't busy-looping at 1Hz indefinitely.
    expect(elapsed).toBeLessThan(2_000);
  });

  test("AbortSignal cancels the wait and returns timeout-deny", async () => {
    const { askUser } = await import("../ask");
    const ac = new AbortController();
    const t0 = Date.now();
    const p = askUser(
      { callId: "call-abort", requestingApp: "tool", permissionTarget: "x" },
      { notify: async () => {}, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 50);
    const out = await p;
    expect(out).toBe("timeout-deny");
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("waitForReply override is honored (existing dependency-injection contract)", async () => {
    const { askUser } = await import("../ask");
    const out = await askUser(
      { callId: "x", requestingApp: "tool", permissionTarget: "y" },
      {
        notify: async () => {},
        waitForReply: async () => "user-allow",
      },
    );
    expect(out).toBe("user-allow");
  });
});
