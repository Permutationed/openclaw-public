import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { loadVoice } from "../voice";

const VOICE_DIR = join(env.HOME, ".openclaw", "dashboard", "channels", "x", "voice");

async function clean() {
  try { await fs.rm(VOICE_DIR, { recursive: true, force: true }); } catch {}
}

describe("loadVoice (BUG #40 medium symlink prompt-injection)", () => {
  beforeEach(async () => {
    await clean();
    await fs.mkdir(VOICE_DIR, { recursive: true });
  });
  afterEach(clean);

  test("loads regular .md files", async () => {
    await fs.writeFile(join(VOICE_DIR, "a.md"), "hello world", "utf8");
    await fs.writeFile(join(VOICE_DIR, "b.md"), "second", "utf8");
    const v = await loadVoice();
    expect(v.length).toBe(2);
  });

  test("ignores non-.md files", async () => {
    await fs.writeFile(join(VOICE_DIR, "a.md"), "ok", "utf8");
    await fs.writeFile(join(VOICE_DIR, "ignore.txt"), "skip", "utf8");
    const v = await loadVoice();
    expect(v.length).toBe(1);
  });

  test("BUG #40: symlinks to arbitrary files are skipped, not slurped", async () => {
    // Place a real voice file plus a symlink pointing AT it but with a
    // .md name. The previous code returned both because it followed
    // symlinks blindly via readFile. The fix uses withFileTypes:true and
    // skips dirent.isFile() === false, which is the case for symlinks.
    const real = join(VOICE_DIR, "real.md");
    await fs.writeFile(real, "real content", "utf8");
    const symPath = join(VOICE_DIR, "evil.md");
    try {
      await fs.symlink(real, symPath);
    } catch (err) {
      // Some filesystems disallow symlinks; skip the assertion in that case.
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const v = await loadVoice();
    // Only `real.md` is a regular file. The symlink `evil.md` is excluded.
    const names = v.map((e) => e.filename).sort();
    expect(names).toEqual(["real.md"]);
  });
});
