import { test, expect } from "playwright/test";

test.describe.configure({ mode: "serial", timeout: 60_000 });

test("Outbound tab renders the campaigns list with the toolbar Start-new button", async ({
  page,
}) => {
  await page.goto("/email", { waitUntil: "domcontentloaded" });

  const outboundTab = page.getByRole("tab", { name: /^Outbound/i });
  // expect.toPass retries the click until React has hydrated and the
  // tab actually flips. Without the retry, dev-mode hydration latency
  // races click events on the first hit.
  await expect(async () => {
    await outboundTab.click();
    await expect(outboundTab).toHaveAttribute("aria-selected", "true", {
      timeout: 1500,
    });
  }).toPass({ timeout: 15_000 });

  await expect(
    page.getByRole("button", { name: /Start new campaign/i }),
  ).toBeVisible();
});

test("'+ Start new campaign' swaps to builder; '← Back to campaigns' swaps back", async ({
  page,
}) => {
  await page.goto("/email", { waitUntil: "domcontentloaded" });

  const outboundTab = page.getByRole("tab", { name: /^Outbound/i });
  await expect(async () => {
    await outboundTab.click();
    await expect(outboundTab).toHaveAttribute("aria-selected", "true", {
      timeout: 1500,
    });
  }).toPass({ timeout: 15_000 });

  const startNew = page.getByRole("button", { name: /Start new campaign/i });
  await expect(startNew).toBeVisible();
  await expect(async () => {
    await startNew.click();
    await expect(
      page.getByRole("form", { name: /Campaign builder/i }),
    ).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });

  // The toolbar Start-new button is no longer present.
  await expect(
    page.getByRole("button", { name: /Start new campaign/i }),
  ).toHaveCount(0);

  // Back returns to the list.
  const backBtn = page.getByRole("button", { name: /Back to campaigns/i });
  await expect(backBtn).toBeVisible();
  await expect(async () => {
    await backBtn.click();
    await expect(
      page.getByRole("button", { name: /Start new campaign/i }),
    ).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });

  await expect(page.getByRole("form", { name: /Campaign builder/i })).toHaveCount(0);
});
