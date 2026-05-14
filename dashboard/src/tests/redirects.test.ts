import { test, expect } from "bun:test";
import nextConfig from "../../next.config";

test("next.config exposes a redirects() function", () => {
  expect(typeof nextConfig.redirects).toBe("function");
});

test("next.config pins turbopack root to the dashboard package", () => {
  expect(nextConfig.turbopack?.root).toMatch(/\/dashboard$/);
});

test("redirects() returns exactly four consolidation redirects", async () => {
  const redirects = await nextConfig.redirects!();
  expect(redirects).toHaveLength(4);

  const map = new Map(redirects.map((r) => [r.source, r]));

  // Map.size === array length proves there are no duplicate sources;
  // duplicates would silently win the last write and change runtime behavior.
  expect(map.size).toBe(redirects.length);

  expect(map.get("/actions")).toMatchObject({
    destination: "/",
    permanent: true,
  });
  expect(map.has("/leads")).toBe(false);
  expect(map.get("/audit")).toMatchObject({
    // /audit lands on the bare /history URL because events is the default
    // tab. Avoids a redundant browser-history entry when the user clicks
    // the already-active Events tab (see A2.2 in BUG_AUDIT.md).
    destination: "/history",
    permanent: true,
  });
  expect(map.get("/sessions")).toMatchObject({
    destination: "/history?tab=transcripts",
    permanent: true,
  });
  expect(map.get("/schedule")).toMatchObject({
    destination: "/history?tab=schedule",
    permanent: true,
  });
});

test("every redirect destination resolves to a canonical route or query of one", async () => {
  // Catches typos like `/Histroy?tab=events` that the per-source toMatchObject
  // tests would miss when copy-paste-edited.
  const CANONICAL = new Set(["/", "/leads", "/email", "/linkedin", "/x", "/voice", "/knowledge", "/history", "/settings"]);
  const redirects = await nextConfig.redirects!();
  for (const r of redirects) {
    const path = r.destination.split("?")[0];
    expect(CANONICAL.has(path)).toBe(true);
  }
});

test("redirect destinations have no exact duplicates with the same query", async () => {
  // Destination uniqueness: two sources may legitimately point at /history,
  // but pointing at the same /history?tab=events would mean the same content
  // is reachable via two redirects, which is almost always a copy-paste bug.
  const redirects = await nextConfig.redirects!();
  const destinations = redirects.map((r) => r.destination);
  expect(new Set(destinations).size).toBe(destinations.length);
});
