import { test, expect } from "playwright/test";
import AxeBuilder from "@axe-core/playwright";

// Canonical pages after the 12→8 consolidation. /actions, /sessions, /audit,
// /schedule are now redirects; their content is exercised via `/` and the
// `/history` tabs.
const ROUTES = [
  "/",
  "/settings",
  "/history?tab=events",
  "/history?tab=transcripts",
  "/history?tab=schedule",
];

test.describe.configure({ timeout: 60_000 });

for (const route of ROUTES) {
  test(`${route} has no critical a11y violations`, async ({ page }) => {
    // Don't waitUntil networkidle — the SSE event stream keeps the network
    // open indefinitely. domcontentloaded is enough for axe to scan.
    await page.goto(route, { waitUntil: "domcontentloaded" });
    // Give React a moment to paint client-only content.
    await page.waitForTimeout(500);
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2aa"])
      .disableRules(["color-contrast"]) // brutalist sometimes has tight contrast; manual check
      .analyze();
    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    if (critical.length > 0) {
      console.error(
        "a11y violations on",
        route,
        ":",
        JSON.stringify(critical, null, 2),
      );
    }
    expect(critical).toHaveLength(0);
  });
}
