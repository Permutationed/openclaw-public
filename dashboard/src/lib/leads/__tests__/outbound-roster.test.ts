import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchOutboundRoster,
  __invalidateRosterCacheForTests,
} from "../outbound-roster";

function makeCampaignsDir(): string {
  return mkdtempSync(join(tmpdir(), "outbound-roster-"));
}

function writeRoster(root: string, slug: string, csv: string): void {
  mkdirSync(join(root, slug), { recursive: true });
  writeFileSync(join(root, slug, "roster.csv"), csv);
}

beforeEach(() => {
  __invalidateRosterCacheForTests();
});

describe("matchOutboundRoster", () => {
  it("matches a sender against a campaign roster", async () => {
    const root = makeCampaignsDir();
    writeRoster(
      root,
      "pharma-q2-2026",
      "name,email,company\nAlice,alice@biotech.co,Biotech\nBob,bob@example.org,Example",
    );

    const m = await matchOutboundRoster("alice@biotech.co", { campaignsDir: root });
    expect(m).toEqual({ slug: "pharma-q2-2026" });
  });

  it("is case-insensitive on email", async () => {
    const root = makeCampaignsDir();
    writeRoster(root, "c1", "name,email\nA,Mark@Example.COM");
    expect(await matchOutboundRoster("mark@example.com", { campaignsDir: root })).toEqual({
      slug: "c1",
    });
  });

  it("returns null when no match", async () => {
    const root = makeCampaignsDir();
    writeRoster(root, "c1", "name,email\nA,a@b.c");
    expect(await matchOutboundRoster("nobody@nowhere.io", { campaignsDir: root })).toBeNull();
  });

  it("handles a missing campaigns directory gracefully", async () => {
    expect(
      await matchOutboundRoster("anyone@example.com", {
        campaignsDir: "/tmp/openclaw-does-not-exist-" + Math.random(),
      }),
    ).toBeNull();
  });

  it("tolerates quoted CSV fields with commas", async () => {
    const root = makeCampaignsDir();
    writeRoster(
      root,
      "c2",
      'name,email,company\n"Smith, John",john@x.com,"Acme, Inc"',
    );
    expect(await matchOutboundRoster("john@x.com", { campaignsDir: root })).toEqual({
      slug: "c2",
    });
  });

  it("skips campaigns that lack an email column", async () => {
    const root = makeCampaignsDir();
    writeRoster(root, "broken", "name,company\nAlice,Acme");
    writeRoster(root, "good", "name,email\nBob,bob@x.com");
    expect(await matchOutboundRoster("bob@x.com", { campaignsDir: root })).toEqual({
      slug: "good",
    });
  });
});
