import { describe, expect, test } from "bun:test";
import { restoreFromShipFailure } from "../ship-via-claude";

describe("restoreFromShipFailure (BUG_AUDIT #025)", () => {
  test("runs reset --hard <sha> and checkout <branch>", async () => {
    const calls: string[] = [];
    const exec = async (cmd: string) => { calls.push(cmd); return ""; };
    const preSha = "a".repeat(40);
    await restoreFromShipFailure({ preSha, preBranch: "main", exec });
    expect(calls.some((c) => c.includes(`reset --hard ${preSha}`))).toBe(true);
    expect(calls.some((c) => c.includes("checkout main"))).toBe(true);
  });
  test("rejects malformed preSha", async () => {
    await expect(restoreFromShipFailure({ preSha: "not-hex", preBranch: "main", exec: async () => "" }))
      .rejects.toThrow();
  });
  test("rejects branch with shell metachars", async () => {
    await expect(restoreFromShipFailure({ preSha: "a".repeat(40), preBranch: "main;rm -rf /", exec: async () => "" }))
      .rejects.toThrow();
  });
  test("works with empty preBranch (detached HEAD) using SHA as fallback", async () => {
    const calls: string[] = [];
    const exec = async (cmd: string) => { calls.push(cmd); return ""; };
    const preSha = "b".repeat(40);
    await restoreFromShipFailure({ preSha, preBranch: "", exec });
    expect(calls.some((c) => c.includes(`reset --hard ${preSha}`))).toBe(true);
    // When preBranch is empty, checkout uses the SHA
    expect(calls.some((c) => c.includes(`checkout ${preSha}`))).toBe(true);
  });
});
