import { test, expect, describe } from "bun:test";
import { spawnWithStdinBody } from "../spawn-safe";

describe("spawnWithStdinBody", () => {
  test("pipes the body to stdin, leaves args clean", async () => {
    const res = await spawnWithStdinBody("/bin/cat", [], "secret-prompt-text");
    expect(res.stdout).toBe("secret-prompt-text");
    expect(res.argv).toEqual(["/bin/cat"]); // no secret in argv
    expect(res.code).toBe(0);
  });

  test("returns nonzero exit + stderr on failing process", async () => {
    const res = await spawnWithStdinBody("/usr/bin/false", [], "");
    expect(res.code).not.toBe(0);
  });

  test("aborts via signal", async () => {
    const ctrl = new AbortController();
    const p = spawnWithStdinBody("/bin/sh", ["-c", "sleep 5"], "", {
      signal: ctrl.signal,
    });
    setTimeout(() => ctrl.abort(), 30);
    const res = await p;
    expect(res.code).not.toBe(0);
  });
});
