import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/** isProbablyRunningElsewhere must compare against per-boot UUID (not pid) so a recycled pid or stale on-disk pid can't double-fire. */
describe("flows/scheduler same-process escape uses BOOT_UUID, not pid", () => {
  const SRC = readFileSync(
    new URL("../scheduler.ts", import.meta.url),
    "utf8",
  );
  const CFG_SRC = readFileSync(
    new URL("../automations-config.ts", import.meta.url),
    "utf8",
  );

  test("module-level BOOT_UUID exists and is generated via randomUUID", () => {
    expect(SRC).toMatch(/const\s+BOOT_UUID\s*=\s*randomUUID\(\)/);
    expect(SRC).toMatch(/import\s+\{\s*randomUUID\s*\}\s+from\s+["']node:crypto["']/);
  });

  test("isProbablyRunningElsewhere compares against BOOT_UUID, not process.pid", () => {
    const fnSlice = SRC.slice(
      SRC.indexOf("function isProbablyRunningElsewhere"),
      SRC.indexOf("function isDue"),
    );
    expect(fnSlice).toMatch(/entry\.lastStartedBootUuid\s*===\s*BOOT_UUID/);
    // The buggy pid comparison must NOT live anywhere in the predicate.
    expect(fnSlice).not.toMatch(/entry\.lastStartedPid\s*===\s*process\.pid/);
  });

  test("runOne writes BOTH lastStartedPid AND lastStartedBootUuid on fire", () => {
    const runOneSlice = SRC.slice(
      SRC.indexOf("async function runOne"),
      SRC.length,
    );
    // Initial write at fire-time.
    expect(runOneSlice).toMatch(/lastStartedPid:\s*process\.pid[\s\S]*?lastStartedBootUuid:\s*BOOT_UUID/);
    // Both end-of-run cleanup branches (success + thrown) clear the boot uuid.
    const clears = runOneSlice.match(/lastStartedBootUuid:\s*undefined/g) ?? [];
    expect(clears.length).toBe(2);
  });

  test("AutomationEntry type carries lastStartedBootUuid", () => {
    expect(CFG_SRC).toMatch(/lastStartedBootUuid\?:\s*string/);
  });

  test("[D-B1 D-2] runOne timeout branch releases inFlight slot for hung flows", () => {
    // A flow whose underlying promise NEVER settles previously left the
    // per-flow inFlight Set entry permanent: the scheduler kept skipping
    // the flow on every tick for the rest of the boot. The fix releases
    // inFlight from inside the catch branch when the error came from
    // withTimeout.
    const runOneSlice = SRC.slice(
      SRC.indexOf("async function runOne"),
      SRC.length,
    );
    // The catch branch must contain BOTH the setEntry write AND the
    // inFlight.delete(name) so a hung flow doesn't permanently block.
    expect(runOneSlice).toMatch(/catch \(err\)[\s\S]*?timedOutLogged[\s\S]*?inFlight\.delete\(name\)/);
    // Confirm timedOutLogged is set from TimeoutError so we don't
    // double-release when a flow simply rejects normally (the .finally
    // on flowPromise still runs and deletes).
    expect(runOneSlice).toMatch(/timedOutLogged\s*=\s*\(err as Error\)\.name === "TimeoutError"/);
  });

  test("__schedulerBootUuid() returns a valid UUID and is stable per process", async () => {
    const { __schedulerBootUuid } = await import("../scheduler");
    const a = __schedulerBootUuid();
    const b = __schedulerBootUuid();
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
