import { test, expect } from "playwright/test";

// Run email specs serially so we don't race Next.js dev-mode on-demand
// compilation across the three /email-touching specs (parallel hits cause
// the first fetcher to compile while later fetchers see a half-rendered
// page that hasn't hydrated; clicks don't update state).
test.describe.configure({ mode: "serial", timeout: 60_000 });

test("Email page renders the two tabs and switches between them", async ({
  page,
}) => {
  await page.goto("/email", { waitUntil: "domcontentloaded" });
  // Wait for React hydration: the tablist appears server-side immediately,
  // but click handlers only attach after the client bundle hydrates. In
  // dev mode under parallel compilation, this can take 1–3s. We probe by
  // clicking and re-clicking until the click actually toggles state, with
  // a generous timeout (the assertion below already polls).

  // Tablist is present; wait for it before asserting individual tabs.
  await expect(page.getByRole("tablist", { name: /Email views/i })).toBeVisible();

  const inboxTab = page.getByRole("tab", { name: /Important Inbox/i });
  const outboundTab = page.getByRole("tab", { name: /^Outbound/i });

  await expect(inboxTab).toBeVisible();
  await expect(outboundTab).toBeVisible();

  // Default active tab is Important Inbox.
  await expect(inboxTab).toHaveAttribute("aria-selected", "true");
  await expect(outboundTab).toHaveAttribute("aria-selected", "false");

  // Inbox tab content: DraftMakerCard + ToDoTodayCard headings visible.
  await expect(page.getByText(/DRAFT MAKER/)).toBeVisible();
  await expect(page.getByText(/TO DO TODAY/)).toBeVisible();

  // Switch to Outbound. Inbox-only affordances should disappear; outbound
  // affordances (the "+ Start new campaign" button or the empty-state copy)
  // should appear.
  // expect.toPass retries the click until React has hydrated and state
  // actually flips. Without the retry loop, dev-mode hydration latency
  // races click events on first hit.
  await expect(async () => {
    await outboundTab.click();
    await expect(outboundTab).toHaveAttribute("aria-selected", "true", {
      timeout: 1500,
    });
  }).toPass({ timeout: 15_000 });
  await expect(inboxTab).toHaveAttribute("aria-selected", "false");
  await expect(page.getByText(/DRAFT MAKER/)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Start new campaign/i }),
  ).toBeVisible();

  // Switch back to Important Inbox.
  await expect(async () => {
    await inboxTab.click();
    await expect(inboxTab).toHaveAttribute("aria-selected", "true", {
      timeout: 1500,
    });
  }).toPass({ timeout: 15_000 });
  await expect(outboundTab).toHaveAttribute("aria-selected", "false");
  await expect(page.getByText(/DRAFT MAKER/)).toBeVisible();
});
