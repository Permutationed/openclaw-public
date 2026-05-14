import { test, expect } from "bun:test";
import {
  applyPendingInvite,
  applyWithdrawn,
  canonicalizeProfileUrl,
  type AcceptanceState,
} from "@/lib/linkedin-bot/acceptance";

const NOW = "2026-05-04T12:00:00.000Z";

const BASE: AcceptanceState = {
  perTarget: {
    "https://www.linkedin.com/in/p1": {
      slug: "vc-april",
      name: "Pending One",
      profileUrl: "https://www.linkedin.com/in/p1",
      lastStatus: "pending",
      firstSeenPendingAt: "2026-04-12T00:00:00.000Z",
      lastSeenAt: "2026-05-03T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/a1": {
      slug: "vc-april",
      name: "Accepted One",
      profileUrl: "https://www.linkedin.com/in/a1",
      lastStatus: "accepted",
      acceptedAt: "2026-04-30T00:00:00.000Z",
      lastSeenAt: "2026-05-03T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/w1": {
      slug: "vc-april",
      name: "Withdrawn One",
      profileUrl: "https://www.linkedin.com/in/w1",
      lastStatus: "withdrawn",
      withdrawnAt: "2026-04-15T00:00:00.000Z",
      lastSeenAt: "2026-04-15T00:00:00.000Z",
    },
  },
  pendingDigest: [],
};

test("applyWithdrawn flips a pending target to withdrawn and stamps timestamps", () => {
  const r = applyWithdrawn(BASE, {
    profileUrl: "https://www.linkedin.com/in/p1",
    reason: "manual",
    now: NOW,
  });
  expect(r.changed).toBe(true);
  const updated = r.state.perTarget["https://www.linkedin.com/in/p1"];
  expect(updated?.lastStatus).toBe("withdrawn");
  expect(updated?.withdrawnAt).toBe(NOW);
  expect(updated?.withdrawnReason).toBe("manual");
  expect(updated?.lastSeenAt).toBe(NOW);
  // Original firstSeenPendingAt is preserved so we can audit how long it was pending.
  expect(updated?.firstSeenPendingAt).toBe("2026-04-12T00:00:00.000Z");
});

test("applyWithdrawn returns changed:false for an unknown profileUrl", () => {
  const r = applyWithdrawn(BASE, {
    profileUrl: "https://www.linkedin.com/in/never-seen",
    now: NOW,
  });
  expect(r.changed).toBe(false);
  expect(r.state).toBe(BASE);
});

test("applyWithdrawn is idempotent on already-withdrawn rows", () => {
  const r = applyWithdrawn(BASE, {
    profileUrl: "https://www.linkedin.com/in/w1",
    reason: "auto-sweep",
    now: NOW,
  });
  expect(r.changed).toBe(false);
  // Existing withdrawnAt is left intact.
  expect(r.state.perTarget["https://www.linkedin.com/in/w1"]?.withdrawnAt).toBe(
    "2026-04-15T00:00:00.000Z",
  );
});

test("applyWithdrawn flips an accepted target if the operator chose to withdraw", () => {
  // Accepted invites can also be 'withdrawn' (Remove connection) so applyWithdrawn
  // shouldn't refuse — only refuse on the unchanged-state cases above.
  const r = applyWithdrawn(BASE, {
    profileUrl: "https://www.linkedin.com/in/a1",
    reason: "manual",
    now: NOW,
  });
  expect(r.changed).toBe(true);
  expect(
    r.state.perTarget["https://www.linkedin.com/in/a1"]?.lastStatus,
  ).toBe("withdrawn");
});

test("applyWithdrawn does not mutate the input state", () => {
  const before = JSON.parse(JSON.stringify(BASE));
  applyWithdrawn(BASE, {
    profileUrl: "https://www.linkedin.com/in/p1",
    reason: "manual",
    now: NOW,
  });
  expect(BASE).toEqual(before);
});

// BUG-A-4 (high): the route layer (and setWithdrawn) must canonicalize
// the incoming profileUrl before looking up perTarget — acceptance state
// is keyed by canonical form (no trailing slash, www host, no query),
// and the operator/UI may pass a raw href with any of those variations.
// Without canonicalization at the call site, the state lookup misses and
// applyWithdrawn returns changed:false for valid pending invites.
test("BUG-A-4: applyWithdrawn finds the canonical key when callers pre-canonicalize", () => {
  const trailing = "https://www.linkedin.com/in/p1/";
  const canon = canonicalizeProfileUrl(trailing);
  expect(canon).toBe("https://www.linkedin.com/in/p1");
  const r = applyWithdrawn(BASE, {
    profileUrl: canon,
    reason: "manual",
    now: NOW,
  });
  expect(r.changed).toBe(true);
  expect(r.state.perTarget["https://www.linkedin.com/in/p1"]?.lastStatus).toBe(
    "withdrawn",
  );
});

test("BUG-A-4: applyWithdrawn misses without canonicalization (regression guard)", () => {
  // This documents the underlying constraint that makes canonicalization at
  // the caller boundary necessary — applyWithdrawn does an exact key lookup,
  // so non-canonical inputs would slip past the state map silently.
  const trailing = "https://www.linkedin.com/in/p1/";
  const r = applyWithdrawn(BASE, {
    profileUrl: trailing,
    reason: "manual",
    now: NOW,
  });
  expect(r.changed).toBe(false);
});

test("BUG-A-4: canonicalize handles common LinkedIn URL variants", () => {
  // Trailing slash dropped
  expect(canonicalizeProfileUrl("https://www.linkedin.com/in/p1/")).toBe(
    "https://www.linkedin.com/in/p1",
  );
  // Locale subdomain rewritten to www
  expect(canonicalizeProfileUrl("https://uk.linkedin.com/in/p1")).toBe(
    "https://www.linkedin.com/in/p1",
  );
  // Query string stripped
  expect(
    canonicalizeProfileUrl(
      "https://www.linkedin.com/in/p1?miniProfileUrn=foo",
    ),
  ).toBe("https://www.linkedin.com/in/p1");
  // Hash stripped
  expect(canonicalizeProfileUrl("https://www.linkedin.com/in/p1#section")).toBe(
    "https://www.linkedin.com/in/p1",
  );
});

test("applyPendingInvite creates a pending outgoing row immediately after send", () => {
  const r = applyPendingInvite(
    { perTarget: {}, pendingDigest: [] },
    {
      slug: "campaign2-linkedin",
      name: "New Invite",
      profileUrl: "https://www.linkedin.com/in/new-invite/",
      now: NOW,
    },
  );
  expect(r.changed).toBe(true);
  const entry = r.state.perTarget["https://www.linkedin.com/in/new-invite"];
  expect(entry?.lastStatus).toBe("pending");
  expect(entry?.firstSeenPendingAt).toBe(NOW);
  expect(entry?.lastSeenAt).toBe(NOW);
});

test("applyPendingInvite preserves the first pending timestamp on refresh", () => {
  const r = applyPendingInvite(BASE, {
    slug: "vc-april",
    name: "Pending One",
    profileUrl: "https://www.linkedin.com/in/p1/",
    now: NOW,
  });
  expect(r.changed).toBe(true);
  expect(r.state.perTarget["https://www.linkedin.com/in/p1"]?.lastStatus).toBe(
    "pending",
  );
  expect(
    r.state.perTarget["https://www.linkedin.com/in/p1"]?.firstSeenPendingAt,
  ).toBe("2026-04-12T00:00:00.000Z");
  expect(r.state.perTarget["https://www.linkedin.com/in/p1"]?.lastSeenAt).toBe(
    NOW,
  );
});

test("applyPendingInvite does not downgrade accepted targets", () => {
  const r = applyPendingInvite(BASE, {
    slug: "vc-april",
    name: "Accepted One",
    profileUrl: "https://www.linkedin.com/in/a1",
    now: NOW,
  });
  expect(r.changed).toBe(false);
  expect(r.state).toBe(BASE);
});
