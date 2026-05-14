import { describe, expect, it, vi, beforeEach } from "vitest";
import * as child from "node:child_process";
import {
  __resetCodeShippedForTests,
  codeShipped,
} from "@/lib/dashboard/code-shipped";

vi.mock("node:child_process");

describe("codeShipped", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    __resetCodeShippedForTests();
  });

  it("parses git numstat for LOC added/deleted in last 24h", () => {
    vi.mocked(child.execFileSync).mockImplementation((_bin, args) => {
      const a = args as string[];
      if (a.includes("--numstat")) return "10\t2\tfoo.ts\n5\t0\tbar.ts\n" as any;
      if (a.includes("--oneline")) return "abc 1\ndef 2\nghi 3\n" as any;
      return "" as any;
    });
    const out = codeShipped();
    expect(out.locAdded).toBe(15);
    expect(out.locDeleted).toBe(2);
    expect(out.commits24h).toBe(3);
  });

  it("returns zeros when git fails", () => {
    vi.mocked(child.execFileSync).mockImplementation(() => {
      throw new Error("not a git repo");
    });
    const out = codeShipped();
    expect(out.locAdded).toBe(0);
    expect(out.commits24h).toBe(0);
    expect(out.streakDays).toBe(0);
  });

  it("does not warn when no git repo is discoverable", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(child.execFileSync).mockImplementation(() => {
      throw new Error("not a git repo");
    });

    const out = codeShipped();

    expect(out.locAdded).toBe(0);
    expect(out.commits24h).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("uses the current dashboard repo when ~/.openclaw is not a git repo", () => {
    vi.mocked(child.execFileSync).mockImplementation((_bin, args, opts) => {
      const a = args as string[];
      const cwd = (opts as { cwd?: string }).cwd;
      if (a[0] === "rev-parse") {
        if (cwd === process.cwd()) return "/repo\n" as any;
        throw new Error("not a git repo");
      }
      if (a.includes("--numstat")) return "4\t1\tfoo.ts\n" as any;
      if (a.includes("--oneline")) return "abc 1\n" as any;
      return "" as any;
    });

    const out = codeShipped();

    expect(out.locAdded).toBe(4);
    expect(out.commits24h).toBe(1);
    const logCalls = vi
      .mocked(child.execFileSync)
      .mock.calls.filter(([, args]) => (args as string[])[0] === "log");
    expect(
      logCalls.every(
        ([, , opts]) => (opts as { cwd?: string }).cwd === process.cwd(),
      ),
    ).toBe(true);
  });

  it("counts a streak of consecutive days with at least one commit", () => {
    const today = new Date();
    const day = (n: number) =>
      new Date(today.getTime() - n * 86_400_000).toISOString().slice(0, 10);
    const log = [day(0), day(1), day(2), day(4)].join("\n") + "\n";
    vi.mocked(child.execFileSync).mockImplementation((_b, args) => {
      const a = args as string[];
      if (a.includes("--numstat")) return "" as any;
      if (a.includes("--oneline")) return "" as any;
      if (a.includes("--format=%cs")) return log as any;
      return "" as any;
    });
    const out = codeShipped();
    expect(out.streakDays).toBe(3); // today, today-1, today-2 — gap on day 3 ends the streak
  });
});
