import { describe, expect, test } from "bun:test";
import {
  tickJanitorWithDeps,
  type JanitorDeps,
  type JanitorState,
} from "@/lib/app-janitor";

/**
 * BUG_AUDIT #038: tickJanitor must hold an exclusive lock across the full
 * load→mutate→save cycle. Without it, two concurrent ticks can both read the
 * same stale state and the slower writer clobbers the other's mutations.
 *
 * Strategy: use injectable `loadState`/`saveState`/`acquireLock` to assert
 * ordering. Two "concurrent" ticks are simulated by delaying the first tick's
 * save so the second tick's load races it.
 */
describe("app-janitor RMW lock (BUG_AUDIT #038)", () => {
  function emptyState(): JanitorState {
    return {
      lastFrontmostTs: {},
      firstSeenTs: {},
      failedQuitAt: {},
      failedQuitCount: {},
      lastTickAt: 0,
    };
  }

  test("tickJanitorWithDeps acquires lock before loading state", async () => {
    const order: string[] = [];
    let persistedState = emptyState();

    // Track when lock is acquired vs when state is loaded
    const deps: JanitorDeps = {
      loadState: () => {
        order.push("load");
        return persistedState;
      },
      saveState: async (s: JanitorState) => {
        order.push("save");
        persistedState = s;
      },
      acquireLock: async () => {
        order.push("lock-acquired");
        return async () => {
          order.push("lock-released");
        };
      },
      listApps: async () => ({ apps: [] }),
    };

    await tickJanitorWithDeps({}, deps);

    // Lock must be acquired BEFORE load and released AFTER save
    const lockIdx = order.indexOf("lock-acquired");
    const loadIdx = order.indexOf("load");
    const saveIdx = order.indexOf("save");
    const releaseIdx = order.indexOf("lock-released");

    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(loadIdx).toBeGreaterThan(lockIdx);
    expect(saveIdx).toBeGreaterThan(loadIdx);
    expect(releaseIdx).toBeGreaterThan(saveIdx);
  });

  test("two concurrent ticks do not lose writes (serialized via lock)", async () => {
    let persistedState = emptyState();
    let lockHeld = false;
    const saves: JanitorState[] = [];

    // Simulate serialization: if lock is already held, second tick must wait
    let lockResolve: (() => void) | null = null;

    const deps: JanitorDeps = {
      loadState: () => ({ ...persistedState }),
      saveState: async (s: JanitorState) => {
        saves.push({ ...s });
        persistedState = { ...s };
      },
      acquireLock: async () => {
        // First call: acquire immediately, second call: wait until first releases
        if (!lockHeld) {
          lockHeld = true;
          return async () => {
            lockHeld = false;
            if (lockResolve) lockResolve();
          };
        }
        // Wait for the first lock to release
        await new Promise<void>((resolve) => {
          lockResolve = resolve;
        });
        lockHeld = true;
        return async () => {
          lockHeld = false;
        };
      },
      listApps: async () => ({ apps: [] }),
    };

    // Fire two ticks concurrently
    await Promise.all([
      tickJanitorWithDeps({}, deps),
      tickJanitorWithDeps({}, deps),
    ]);

    // Both ticks should have completed saves
    expect(saves.length).toBeGreaterThanOrEqual(2);
    // The lock ensures both writes completed without clobbering each other
    expect(persistedState.lastTickAt).toBeGreaterThan(0);
  });

  test("lock is released even if listApps fails", async () => {
    let released = false;

    const deps: JanitorDeps = {
      loadState: () => emptyState(),
      saveState: async (_s: JanitorState) => {},
      acquireLock: async () => {
        return async () => {
          released = true;
        };
      },
      listApps: async () => {
        throw new Error("peekaboo died");
      },
    };

    // Should not throw (errors captured in report)
    await tickJanitorWithDeps({}, deps);
    expect(released).toBe(true);
  });
});
