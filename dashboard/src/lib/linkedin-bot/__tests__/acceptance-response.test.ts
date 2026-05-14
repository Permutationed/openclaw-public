import { test, expect } from "bun:test";
import {
  buildAcceptanceResponse,
  type AcceptanceState,
} from "@/lib/linkedin-bot/acceptance";

const FIXTURE: AcceptanceState = {
  perTarget: {
    "https://www.linkedin.com/in/a": {
      slug: "vc-april",
      name: "Alpha",
      profileUrl: "https://www.linkedin.com/in/a",
      lastStatus: "pending",
      firstSeenPendingAt: "2026-04-15T00:00:00.000Z",
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/b": {
      slug: "vc-april",
      name: "Bravo",
      profileUrl: "https://www.linkedin.com/in/b",
      lastStatus: "accepted",
      acceptedAt: "2026-04-30T00:00:00.000Z",
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/c": {
      slug: "vc-april",
      name: "Charlie",
      profileUrl: "https://www.linkedin.com/in/c",
      lastStatus: "withdrawn",
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
  },
  pendingDigest: [],
  lastPollAt: "2026-05-04T01:00:00.000Z",
  lastDigestAt: "2026-05-04T00:00:00.000Z",
};

test("buildAcceptanceResponse returns counts only by default (backwards compatible)", () => {
  const r = buildAcceptanceResponse(FIXTURE, { includePerTarget: false });
  expect(r.counts).toEqual({ pending: 1, accepted: 1, unknown: 0, withdrawn: 1 });
  expect(r.pendingDigestSize).toBe(0);
  expect(r.lastPollAt).toBe("2026-05-04T01:00:00.000Z");
  expect(r.lastDigestAt).toBe("2026-05-04T00:00:00.000Z");
  expect("perTarget" in r).toBe(false);
});

test("buildAcceptanceResponse with includePerTarget=true exposes the full map", () => {
  const r = buildAcceptanceResponse(FIXTURE, { includePerTarget: true });
  expect(r.counts.pending).toBe(1);
  expect(r.perTarget).toBeDefined();
  expect(typeof r.perTarget).toBe("object");
  expect(Object.keys(r.perTarget!).length).toBe(3);
  expect(r.perTarget!["https://www.linkedin.com/in/a"]?.lastStatus).toBe(
    "pending",
  );
});

test("buildAcceptanceResponse handles empty state cleanly", () => {
  const r = buildAcceptanceResponse(
    { perTarget: {}, pendingDigest: [] },
    { includePerTarget: true },
  );
  expect(r.counts).toEqual({ pending: 0, accepted: 0, unknown: 0, withdrawn: 0 });
  expect(r.pendingDigestSize).toBe(0);
  expect(r.lastPollAt).toBeNull();
  expect(r.lastDigestAt).toBeNull();
  expect(r.perTarget).toEqual({});
});

test("pollAcceptance scrolls LinkedIn's nested sent-invite list", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(
    join(process.cwd(), "src/lib/linkedin-bot/acceptance.ts"),
    "utf8",
  );
  expect(src).toContain("scrollSentInvitesList(page)");
  expect(src).toContain('document.querySelector("main")');
  expect(src).toContain("MAX_SCROLLS = 80");
});
