import { test, expect } from "playwright/test";

// Canonical pages after the consolidation. Legacy routes
// (/sessions, /actions, /audit, /schedule) now 308-redirect to the
// canonical destinations below; `/leads` is an active CRM surface.
const CANONICAL_ROUTES = [
  "/",
  "/leads",
  "/email",
  "/history?tab=events",
  "/history?tab=transcripts",
  "/history?tab=schedule",
  "/linkedin",
  "/x",
  "/voice",
  "/knowledge",
  "/settings",
];

// Sources that must always 308-redirect to the consolidated destinations.
const REDIRECT_SOURCES: Array<{ from: string; to: string }> = [
  { from: "/actions", to: "/" },
  { from: "/audit", to: "/history" },
  { from: "/sessions", to: "/history?tab=transcripts" },
  { from: "/schedule", to: "/history?tab=schedule" },
];

function slugFor(route: string): string {
  return route.replace(/\?/g, "-q-").replace(/=/g, "-").replace(/&/g, "-and-").replace(/\//g, "_") || "_root";
}

test.describe.configure({ timeout: 60_000 });

for (const route of CANONICAL_ROUTES) {
  for (const theme of ["b", "c"] as const) {
    test(`${route} @ theme ${theme}`, async ({ page }) => {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await page.evaluate(
        (t) => localStorage.setItem("openclaw-theme", t),
        theme,
      );
      await page.goto(route, { waitUntil: "domcontentloaded" });
      // SSE keeps the network open; a short settle is enough.
      await page.waitForTimeout(800);
      // Hide dynamic ticker/clock text while preserving the chrome color.
      await page.addStyleTag({
        content:
          '[data-testid="topbar-clock"], [data-ticker-track] { visibility: hidden !important; } [data-ticker-track] { animation: none !important; }',
      });
      await expect(page).toHaveScreenshot(
        `${slugFor(route)}-${theme}.png`,
        {
          fullPage: true,
          animations: "disabled",
          maxDiffPixelRatio: 0.02,
        },
      );
    });
  }
}

// Verify each removed route is a 308 redirect to its canonical destination.
// Behavioral test, not a visual snapshot — keeps the redirect contract
// covered even though screenshots only target canonical URLs.
for (const { from, to } of REDIRECT_SOURCES) {
  test(`redirect ${from} → ${to}`, async ({ request }) => {
    const r = await request.get(from, { maxRedirects: 0, failOnStatusCode: false });
    expect(r.status()).toBe(308);
    expect(r.headers().location).toBe(to);
  });
}
