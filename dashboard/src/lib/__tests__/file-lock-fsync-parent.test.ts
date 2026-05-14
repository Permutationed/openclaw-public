import { test, expect, describe } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { atomicWrite } from "../file-lock";

describe("atomicWrite fsync parent dir (BUG_AUDIT #084)", () => {
  test("write completes successfully and data is on disk", async () => {
    const path = join(tmpdir(), `fsync-parent-smoke-${Date.now()}.txt`);
    await atomicWrite(path, "durability-check");
    const got = await fs.readFile(path, "utf8");
    expect(got).toBe("durability-check");
    await fs.unlink(path);
  });

  test("injectable _fsyncDir is called with parent directory path", async () => {
    const path = join(tmpdir(), `fsync-parent-spy-${Date.now()}.txt`);
    const called: string[] = [];
    const spy = async (dir: string) => { called.push(dir); };
    await atomicWrite(path, "hello", { _fsyncDir: spy });
    expect(called).toHaveLength(1);
    expect(called[0]).toBe(dirname(path));
    await fs.unlink(path);
  });

  test("no tmp file left behind when _fsyncDir is injected", async () => {
    const base = `fsync-parent-clean-${Date.now()}`;
    const path = join(tmpdir(), `${base}.txt`);
    await atomicWrite(path, "x", { _fsyncDir: async () => {} });
    const dir = await fs.readdir(tmpdir());
    const tmps = dir.filter((n) => n.startsWith(base) && n.endsWith(".tmp"));
    expect(tmps.length).toBe(0);
    await fs.unlink(path);
  });
});
