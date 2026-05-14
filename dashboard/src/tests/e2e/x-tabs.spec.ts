import { test, expect } from "playwright/test";

test.describe.configure({ timeout: 60_000 });

test("X page renders the three tabs and switches between them", async ({
  page,
}) => {
  await page.goto("/x", { waitUntil: "domcontentloaded" });
  // Tablist is present; wait for it before asserting individual tabs.
  await expect(page.getByRole("tablist")).toBeVisible();

  await expect(
    page.getByRole("tab", { name: /Knowledge Base/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("tab", { name: /Posting Queue/i }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: /Replies/i })).toBeVisible();

  // Knowledge Base tab → KB-specific affordances visible.
  // Use retry-click to handle hydration timing.
  const kbTab = page.getByRole("tab", { name: /Knowledge Base/i });
  await expect.poll(
    async () => {
      await kbTab.click({ trial: false }).catch(() => {});
      return page.getByRole("button", { name: /Refresh all/i }).isVisible();
    },
    { timeout: 15_000, intervals: [200, 500] },
  ).toBe(true);

  // Replies tab → mute keyword button visible.
  const repliesTab = page.getByRole("tab", { name: /Replies/i });
  await expect.poll(
    async () => {
      await repliesTab.click({ trial: false }).catch(() => {});
      return page.getByRole("button", { name: /Mute keyword/i }).isVisible();
    },
    { timeout: 15_000, intervals: [200, 500] },
  ).toBe(true);
});

test("Posting Queue tab shows draft cards with 4 buttons when drafts exist", async ({
  page,
}) => {
  await page.goto("/x", { waitUntil: "domcontentloaded" });
  // Default tab is queue.
  await expect(page.getByRole("tab", { name: /Posting Queue/i })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Wait for either a draft card or the composer's "Generate draft" button.
  const generateBtn = page.getByRole("button", { name: /Generate draft/i });
  await expect(generateBtn).toBeVisible();

  const firstDraft = page.locator('[data-testid="draft-card"]').first();
  if (await firstDraft.count()) {
    // If there is at least one pending draft row, all four buttons should be on it.
    await expect(firstDraft.getByRole("button", { name: /^Edit$/i })).toBeVisible();
    await expect(firstDraft.getByRole("button", { name: /^Skip$/i })).toBeVisible();
    await expect(firstDraft.getByRole("button", { name: /Post now/i })).toBeVisible();
    await expect(firstDraft.getByRole("button", { name: /^Approve$/i })).toBeVisible();
  } else {
    // Empty pending → composer still visible (sanity).
    await expect(generateBtn).toBeVisible();
  }
});

test("Replies tab posts mute-keyword on form submit", async ({ page }) => {
  await page.goto("/x", { waitUntil: "domcontentloaded" });
  await page.getByRole("tab", { name: /Replies/i }).click();

  const repliesTab2 = page.getByRole("tab", { name: /Replies/i });
  await expect.poll(
    async () => {
      await repliesTab2.click({ trial: false }).catch(() => {});
      return page.getByRole("button", { name: /Mute keyword/i }).isVisible();
    },
    { timeout: 15_000, intervals: [200, 500] },
  ).toBe(true);
  const muteBtn = page.getByRole("button", { name: /Mute keyword/i });

  // Stub the POST so we can deterministically assert the body without depending
  // on the live store. GET still falls through to the dev server.
  await page.route("**/api/x/replies", async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
      return;
    }
    await route.fallback();
  });

  await page.getByLabel(/Mute keyword/i).fill("spammy");

  // Race the network and the click so we don't miss the request.
  const reqWait = page.waitForRequest(
    (r) => r.url().includes("/api/x/replies") && r.method() === "POST",
  );
  await muteBtn.click();
  const req = await reqWait;

  expect(req.method()).toBe("POST");
  const body = req.postData() ?? "";
  // Tolerant assertions — order-independent and whitespace-tolerant.
  expect(body).toContain('"action"');
  expect(body).toContain('"mute-keyword"');
  expect(body).toContain('"keyword"');
  expect(body).toContain('"spammy"');

  // Sanity-check via JSON parse for stricter shape match.
  const parsed = JSON.parse(body) as { action?: string; keyword?: string };
  expect(parsed.action).toBe("mute-keyword");
  expect(parsed.keyword).toBe("spammy");
});

test("Post now triggers immediate send path when a pending draft exists", async ({
  page,
}) => {
  await page.goto("/x", { waitUntil: "domcontentloaded" });

  const firstDraft = page.locator('[data-testid="draft-card"]').first();
  if (!(await firstDraft.count())) {
    test.skip(true, "no pending draft in this environment");
    return;
  }

  // Stub the POST so we can deterministically assert the body and avoid the
  // real publish path during E2E.
  await page.route("**/api/x-likes/drafts", async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
      return;
    }
    await route.fallback();
  });

  const postNow = firstDraft.getByRole("button", { name: /Post now/i });
  await expect(postNow).toBeVisible();

  // First tap arms the "tap again to publish" confirm state.
  await postNow.click();
  await expect(
    firstDraft.getByRole("button", { name: /Tap again to publish/i }),
  ).toBeVisible();

  // Second tap actually triggers the POST.
  const reqWait = page.waitForRequest(
    (r) => r.url().includes("/api/x-likes/drafts") && r.method() === "POST",
  );
  await firstDraft.getByRole("button", { name: /Tap again to publish/i }).click();
  const req = await reqWait;

  const body = req.postData() ?? "";
  expect(body).toContain('"priority"');
  expect(body).toContain('"now"');
  const parsed = JSON.parse(body) as {
    action?: string;
    priority?: string;
    id?: string;
  };
  expect(parsed.action).toBe("approve");
  expect(parsed.priority).toBe("now");
});
