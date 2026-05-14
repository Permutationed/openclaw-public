import { test, expect, describe, beforeEach } from "bun:test";
import { mkdtempSync, promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempHome: string;
beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "automations-cfg-"));
  process.env.HOME = tempHome;
  delete require.cache[require.resolve("../automations-config")];
});

describe("setEntry rollback semantics (BUG: cache mutated before save)", () => {
  test("setEntry persists changes that loadAutomations sees", async () => {
    const { setEntry, loadAutomations } = await import("../automations-config");
    await setEntry("test_flow", { enabled: true, cron: "*/5 * * * *", args: {} });
    const cfg = await loadAutomations();
    expect(cfg.flows.test_flow?.enabled).toBe(true);
    expect(cfg.flows.test_flow?.cron).toBe("*/5 * * * *");
  });

  test("[D-B1 D-15] loadAutomations returns deep clones; mutating result cannot leak into cache", async () => {
    const { setEntry, loadAutomations } = await import("../automations-config");
    await setEntry("aliasing", {
      enabled: true,
      cron: "*/5 * * * *",
      args: { scope: ["a", "b"] },
    });
    const cfg1 = await loadAutomations();
    // Mutate a nested array in the returned shape — emulates a flow handler
    // that does `args.scope.push(...)` on the entry it received from the
    // scheduler.
    (cfg1.flows.aliasing!.args.scope as string[]).push("c");
    cfg1.flows.aliasing!.enabled = false;
    // A subsequent fresh read MUST observe the original shape — the cached
    // singleton must not have been aliased through the previous reference.
    const cfg2 = await loadAutomations();
    expect(cfg2.flows.aliasing!.enabled).toBe(true);
    expect(cfg2.flows.aliasing!.args.scope).toEqual(["a", "b"]);
    // Distinct nested object identity confirms deep clone, not shallow.
    expect(cfg2.flows.aliasing!.args).not.toBe(cfg1.flows.aliasing!.args);
  });

  test("when saveAutomations rejects, the cached singleton is NOT mutated", async () => {
    // Mock fsp.rename so the second saveAutomations rejects mid-write.
    // The rollback path must leave `cached` matching the prior on-disk state.
    const fsp = await import("node:fs").then((m) => m.promises);
    const { setEntry, loadAutomations } = await import("../automations-config");
    await setEntry("flow_a", { enabled: true, cron: "0 * * * *", args: {} });
    const before = await loadAutomations();
    const beforeJson = JSON.stringify(before);

    const realRename = fsp.rename;
    let throwOnce = true;
    (fsp as { rename: typeof fsp.rename }).rename = async (...args: Parameters<typeof fsp.rename>) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("synthetic rename failure");
      }
      return realRename(...args);
    };
    let threw = false;
    try {
      await setEntry("flow_a", { enabled: false });
    } catch {
      threw = true;
    } finally {
      (fsp as { rename: typeof fsp.rename }).rename = realRename;
    }
    expect(threw).toBe(true);

    // The cache must remain unchanged when the save fails (no cache write before await rename).
    const after = await loadAutomations();
    expect(JSON.stringify(after)).toBe(beforeJson);
    expect(after.flows.flow_a?.enabled).toBe(true);
  });
});

describe("BUG_AUDIT #113: cache invalidates by mtime", () => {
  test("external write to STATE_FILE is visible on next load (no restart needed)", async () => {
    const { setEntry, loadAutomations, automationsStateFile } = await import(
      "../automations-config"
    );
    // Seed the cache with a known entry.
    await setEntry("ext_edit", { enabled: true, cron: "*/5 * * * *", args: {} });
    const first = await loadAutomations();
    expect(first.flows.ext_edit?.enabled).toBe(true);

    // Simulate a different process editing the state file directly.
    const path = automationsStateFile();
    const onDisk = JSON.parse(await fsp.readFile(path, "utf8"));
    onDisk.flows.ext_edit.enabled = false;
    onDisk.flows.ext_edit.cron = "0 * * * *";
    // Bump the mtime (touch). On many filesystems mtime resolution is 1ms,
    // so we set future-future-tense to avoid same-millisecond rewrite.
    await new Promise((r) => setTimeout(r, 30));
    await fsp.writeFile(path, JSON.stringify(onDisk, null, 2));

    const second = await loadAutomations();
    expect(second.flows.ext_edit?.enabled).toBe(false);
    expect(second.flows.ext_edit?.cron).toBe("0 * * * *");
  });

  test("untouched cache returns same shape (mtime equality short-circuit)", async () => {
    const { setEntry, loadAutomations } = await import("../automations-config");
    await setEntry("stable", { enabled: true, cron: "*/1 * * * *", args: {} });
    const a = await loadAutomations();
    const b = await loadAutomations();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
