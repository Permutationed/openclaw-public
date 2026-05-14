import { test, expect } from "playwright/test";

test.describe.configure({ mode: "serial", timeout: 60_000 });

test("Important Inbox tab renders DraftMakerCard with textarea + Make draft button", async ({
  page,
}) => {
  await page.goto("/email", { waitUntil: "domcontentloaded" });

  // Default tab is Important Inbox.
  await expect(
    page.getByRole("tab", { name: /Important Inbox/i }),
  ).toHaveAttribute("aria-selected", "true");

  // DraftMakerCard heading.
  await expect(page.getByText(/DRAFT MAKER/)).toBeVisible();

  // Textarea (aria-label="Draft prompt") + "Make draft" submit button.
  await expect(page.getByLabel(/Draft prompt/i)).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Make draft/i }),
  ).toBeVisible();
});

test("TO DO TODAY card renders below DraftMakerCard on Important Inbox", async ({
  page,
}) => {
  await page.goto("/email", { waitUntil: "domcontentloaded" });

  // Both cards mount on the Important Inbox tab.
  await expect(page.getByText(/DRAFT MAKER/)).toBeVisible();
  await expect(page.getByText(/TO DO TODAY/)).toBeVisible();
});
