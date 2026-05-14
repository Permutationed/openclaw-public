import { test, expect } from "playwright/test";

test.beforeEach(async ({ page }) => {
  await page.context().clearCookies();
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
});

test("clicking theme C card flips the dashboard to teal accent and persists", async ({
  page,
}) => {
  await page.goto("/settings");
  // default
  await expect(page.locator("html")).toHaveAttribute("data-theme", "b");
  await expect(page.locator('[data-pick="b"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // pick C
  await expect(async () => {
    await page.click('[data-pick="c"]');
    await expect(page.locator('[data-pick="c"]')).toHaveAttribute(
      "aria-pressed",
      "true",
      { timeout: 1500 },
    );
  }).toPass({ timeout: 15_000 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "c");

  // persists across reload
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "c");

  // propagates to home
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "c");
});

test("clicking theme B card returns to rust accent", async ({ page }) => {
  await page.goto("/settings");
  await page.evaluate(() => localStorage.setItem("openclaw-theme", "c"));
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "c");
  await expect(page.locator('[data-pick="c"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await expect(async () => {
    await page.click('[data-pick="b"]');
    await expect(page.locator('[data-pick="b"]')).toHaveAttribute(
      "aria-pressed",
      "true",
      { timeout: 1500 },
    );
  }).toPass({ timeout: 15_000 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "b");
});
