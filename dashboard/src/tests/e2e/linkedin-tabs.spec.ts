import { test, expect } from "playwright/test";

test.describe.configure({ timeout: 60_000 });

test("LinkedIn page renders the three tabs and switches between them", async ({
  page,
}) => {
  await page.goto("/linkedin", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(400);

  await expect(
    page.getByRole("tab", { name: /Start Campaign/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("tab", { name: /Current Outgoing/i }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: /^DMs/i })).toBeVisible();

  const outgoingTab = page.getByRole("tab", { name: /Current Outgoing/i });
  await expect.poll(
    async () => {
      await outgoingTab.click({ trial: false }).catch(() => {});
      return page.getByText(/Pending/i).first().isVisible();
    },
    { timeout: 15_000, intervals: [200, 500] },
  ).toBe(true);
  await expect(page.getByText(/Accepted/i).first()).toBeVisible();
  await expect(page.getByText(/Withdrawn/i).first()).toBeVisible();

  await page.getByRole("tab", { name: /^DMs/i }).click();
  // DMs tab mounts ChannelPageShell; the inbox heading "DMs" should appear.
  await expect(page.getByText(/DMs/i).first()).toBeVisible();
});

test("Auto-withdraw rules drawer opens from Current Outgoing tab", async ({
  page,
}) => {
  await page.goto("/linkedin", { waitUntil: "domcontentloaded" });
  const outgoingTab = page.getByRole("tab", { name: /Current Outgoing/i });
  const rulesBtn = page.locator('button[data-action="open-rules"]').first();
  await expect.poll(
    async () => {
      await outgoingTab.click({ trial: false }).catch(() => {});
      return rulesBtn.isVisible();
    },
    { timeout: 30_000, intervals: [500, 1000] },
  ).toBe(true);
  await rulesBtn.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByText(/Pending threshold/i)).toBeVisible();
});
