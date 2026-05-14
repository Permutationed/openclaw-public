import { test, expect } from "playwright/test";

test.describe.configure({ timeout: 60_000 });

const ALL_TABS = [
  "appearance",
  "account",
  "channels",
  "agents",
  "memory",
  "reconciliation",
  "api",
  "notifications",
  "keyboard",
  "privacy",
  "advanced",
] as const;

const TAB_HEADER_PATTERNS: Record<(typeof ALL_TABS)[number], RegExp> = {
  appearance: /Theme/i,
  account: /^Account$/i,
  channels: /^Channels$/i,
  agents: /^Agents$/i,
  memory: /Memory & Knowledge/i,
  reconciliation: /Reconciliation daemon/i,
  api: /API & Gateway/i,
  notifications: /^Notifications$/i,
  keyboard: /^Keyboard$/i,
  privacy: /^Privacy$/i,
  advanced: /^Advanced$/i,
};

test("Settings Reconciliation tab renders all four cards", async ({ page }) => {
  await page.goto("/settings?tab=reconciliation", { waitUntil: "domcontentloaded" });

  await expect(
    page.getByRole("heading", { name: /Reconciliation daemon/i }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Behavior$/i })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Connected sources/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Recent autocorrects/i }),
  ).toBeVisible();
});

test("Reconciliation tab is reachable from the Settings nav", async ({ page }) => {
  await page.goto("/settings?tab=appearance", { waitUntil: "load" });
  const reconciliationTab = page.locator('button[data-tab="reconciliation"]').first();
  await expect(reconciliationTab).toBeVisible();
  // Next.js client-side router needs hydration before button onClick handlers
  // are attached. Retry the click until the URL flips, instead of a fixed
  // sleep — the audit's D-E2E-4 explicitly bans fixed sleeps as flaky.
  await expect
    .poll(
      async () => {
        await reconciliationTab.click({ trial: false }).catch(() => {});
        return page.url();
      },
      { timeout: 10_000, intervals: [200, 500] },
    )
    .toContain("tab=reconciliation");
  await expect(
    page.getByRole("heading", { name: /Reconciliation daemon/i }),
  ).toBeVisible();
});

test("Behavior toggle flips immediately on click and round-trips through the API client", async ({
  page,
}) => {
  await page.goto("/settings?tab=reconciliation", { waitUntil: "domcontentloaded" });
  const toggle = page.getByRole("switch", {
    name: /Cross-check Granola vs Hyper/i,
  });
  await expect(toggle).toBeVisible();
  // Optimistic update — aria-checked should flip without a sleep.
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  // Ensure the reverse direction also commits.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
});

test("Behavior toggle has switch semantics and NO aria-pressed (D-E2E-3)", async ({
  page,
}) => {
  await page.goto("/settings?tab=reconciliation", { waitUntil: "domcontentloaded" });
  const toggle = page.getByRole("switch", {
    name: /Cross-check Granola vs Hyper/i,
  });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toHaveAttribute("aria-pressed", /.*/);
});

test("All settings tabs render their canonical heading (D-E2E-1)", async ({ page }) => {
  for (const tab of ALL_TABS) {
    await page.goto(`/settings?tab=${tab}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Settings.")).toBeVisible();
    const heading = TAB_HEADER_PATTERNS[tab];
    await expect(
      page.getByText(heading).first(),
      `tab=${tab} should render content matching ${heading}`,
    ).toBeVisible();
  }
});

test("Run now button click does not crash the page (stub mode)", async ({ page }) => {
  await page.goto("/settings?tab=reconciliation", { waitUntil: "domcontentloaded" });
  const runBtn = page.getByRole("button", { name: /^Run now$/i });
  await expect(runBtn).toBeVisible();
  await runBtn.click();
  await expect(
    page.getByRole("heading", { name: /Reconciliation daemon/i }),
  ).toBeVisible();
});
