import { test, expect } from "playwright/test";
import { promises as fs } from "node:fs";
import { join } from "node:path";

test.describe.configure({ mode: "serial", timeout: 60_000 });

const E2E_HOME = join(process.cwd(), ".e2e-home");
const CAMPAIGNS_ROOT = join(E2E_HOME, ".openclaw", "dashboard", "email", "campaigns");

const SLUG = "review-spec-1";
const CAMPAIGN_DIR = join(CAMPAIGNS_ROOT, SLUG);

const ROSTER_CSV = `name,email,company,role
Sarah Lin,sarah@acme.example,Acme Bio,VP Clinical Operations
David Park,david@helix.example,Helix Trials,Director of Biometrics
Elena Cruz,elena@nova.example,NovaRx,Senior Statistician
Mike Chen,mike@pharma.example,PharmaCo,Senior Analyst
`;

const CONFIG_JSON = {
  slug: SLUG,
  name: "E2E review spec campaign",
  createdAt: "2026-04-12T10:00:00Z",
  status: "active" as const,
  sendMode: { kind: "now" as const },
  fromAccount: "owner@astraea.example",
  template: { subject: "Hi {{name}}", body: "Hello {{name}}" },
};

const SENT_JSONL = [
  { email: "sarah@acme.example", name: "Sarah Lin", subject: "Hi Sarah", outlookMessageId: "m1", sentAt: "2026-04-12T15:00:00Z", fromAccount: "owner@astraea.example", ok: true },
  { email: "david@helix.example", name: "David Park", subject: "Hi David", outlookMessageId: "m2", sentAt: "2026-04-12T15:00:30Z", fromAccount: "owner@astraea.example", ok: true },
  { email: "elena@nova.example", name: "Elena Cruz", subject: "Hi Elena", outlookMessageId: "m3", sentAt: "2026-04-12T15:01:00Z", fromAccount: "owner@astraea.example", ok: true },
  { email: "mike@pharma.example", name: "Mike Chen", subject: "Hi Mike", outlookMessageId: "m4", sentAt: "2026-04-12T15:01:30Z", fromAccount: "owner@astraea.example", ok: true },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

const REPLIES_JSONL = [
  { email: "sarah@acme.example", threadId: "t1", receivedAt: "2026-04-12T16:48:00Z", subject: "Re: Hi Sarah — wants demo", matchedBy: "subject+email" },
  { email: "david@helix.example", threadId: "t2", receivedAt: "2026-04-13T09:10:00Z", subject: "Re: Hi David — pricing", matchedBy: "subject+email" },
  { email: "elena@nova.example", threadId: "t3", receivedAt: "2026-04-13T11:25:00Z", subject: "Re: Hi Elena — Q3 timing", matchedBy: "subject+email" },
  { email: "mike@pharma.example", threadId: "t4", receivedAt: "2026-04-14T22:00:00Z", subject: "Re: Hi Mike — Medidata lock-in", matchedBy: "subject+email" },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

// Pre-seed a complete .ai-review.json so the page renders the AI surface
// without needing to call Qwen during the test. Engine cache reads this
// directly when present + fresh.
const FRESH_REVIEW = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  modelId: "Qwen2.5-72B-Instruct-AWQ",
  replyCountAtGeneration: 4,
  rosterCountAtGeneration: 4,
  executiveSummary: {
    whatHappened: "Campaign closed at 100% reply rate in this fixture, with strong biotech ops engagement.",
    whatWorked: ["Stanford alumni hook resonated.", "Roster was tighter than #1."],
    topObjections: [
      { label: "Locked into Medidata", count: 1, rationale: "Mike Chen cites a 3-yr contract" },
    ],
    recommendedNextSteps: ["Send Sarah and David a calendar link this week."],
    suggestionsForNextTime: ["Tighten the next roster to Director+ titles only."],
  },
  themes: [
    { label: "Wants demo from Stanford peer", count: 1, memberEmails: ["sarah@acme.example"] },
    { label: "Pricing question", count: 1, memberEmails: ["david@helix.example"] },
    { label: "Timing — circle back Q3", count: 1, memberEmails: ["elena@nova.example"] },
    { label: "Locked into Medidata", count: 1, memberEmails: ["mike@pharma.example"] },
  ],
  rankedResponders: [
    { email: "sarah@acme.example", name: "Sarah Lin", company: "Acme Bio", role: "VP Clinical Operations", score: "hot", intentTags: ["interested", "wants demo"], themeLabel: "Wants demo from Stanford peer", rationale: "explicit demo ask · decision-maker title", replyExcerpt: "would love a demo", receivedAt: "2026-04-12T16:48:00Z" },
    { email: "david@helix.example", name: "David Park", company: "Helix Trials", role: "Director of Biometrics", score: "hot", intentTags: ["interested", "pricing"], themeLabel: "Pricing question", rationale: "pricing question = bottom-of-funnel", replyExcerpt: "what does this cost", receivedAt: "2026-04-13T09:10:00Z" },
    { email: "elena@nova.example", name: "Elena Cruz", company: "NovaRx", role: "Senior Statistician", score: "warm", intentTags: ["question", "timing"], themeLabel: "Timing — circle back Q3", rationale: "kicked the can to Q3", replyExcerpt: "circle back then", receivedAt: "2026-04-13T11:25:00Z" },
    { email: "mike@pharma.example", name: "Mike Chen", company: "PharmaCo", role: "Senior Analyst", score: "cold", intentTags: ["objection", "already-using-X"], themeLabel: "Locked into Medidata", rationale: "hard no, contract lock-in", replyExcerpt: "locked into a 3-year Medidata contract", receivedAt: "2026-04-14T22:00:00Z" },
  ],
  spotlightNonResponders: [],
};

test.beforeAll(async () => {
  await fs.mkdir(CAMPAIGN_DIR, { recursive: true });
  await fs.writeFile(join(CAMPAIGN_DIR, "config.json"), JSON.stringify(CONFIG_JSON, null, 2));
  await fs.writeFile(join(CAMPAIGN_DIR, "roster.csv"), ROSTER_CSV);
  await fs.writeFile(join(CAMPAIGN_DIR, "sent.jsonl"), SENT_JSONL);
  await fs.writeFile(join(CAMPAIGN_DIR, "replies.jsonl"), REPLIES_JSONL);
  await fs.writeFile(join(CAMPAIGN_DIR, ".ai-review.json"), JSON.stringify(FRESH_REVIEW, null, 2));
});

test.afterAll(async () => {
  // Leave the followup-queue.jsonl on disk for inspection if the queue test
  // failed; subsequent runs reset HOME entirely via webServer's `rm -rf`.
});

test("review page renders all sections for a completed campaign", async ({ page }) => {
  await page.goto(`/email/campaigns/${SLUG}`, { waitUntil: "domcontentloaded" });

  // Header
  await expect(page.locator("[data-campaign-name]")).toContainText("E2E review spec");

  // 5 KPI tiles
  await expect(page.locator("[data-review-stats]")).toBeVisible();

  // AI summary card with all 5 subsections (plus mustard-yellow next-time block)
  await expect(page.locator("[data-ai-summary]")).toBeVisible();
  await expect(page.locator("[data-ai-summary]")).toContainText(/What happened/i);
  await expect(page.locator("[data-ai-summary]")).toContainText(/What worked/i);
  await expect(page.locator("[data-ai-summary]")).toContainText(/Top objections/i);
  await expect(page.locator("[data-ai-summary]")).toContainText(/Recommended next steps/i);
  await expect(page.locator("[data-suggestions-next-time]")).toBeVisible();
  await expect(page.locator("[data-suggestions-next-time]")).toContainText(
    /Suggestions for next time/i,
  );

  // Themes
  await expect(page.locator("[data-themes]")).toBeVisible();
  await expect(page.locator("[data-theme-pills] button[data-theme-pill]")).toHaveCount(5); // All + 4 themes

  // Ranked responders (4)
  await expect(page.locator("[data-ranked-responders] [data-responder-row]")).toHaveCount(4);

  // The locked Hot/Warm/Cold mapping
  await expect(
    page.locator("[data-responder-row][data-email='sarah@acme.example']"),
  ).toHaveAttribute("data-score", "hot");
  await expect(
    page.locator("[data-responder-row][data-email='mike@pharma.example']"),
  ).toHaveAttribute("data-score", "cold");
});

test("clicking a theme pill filters the responder list", async ({ page }) => {
  await page.goto(`/email/campaigns/${SLUG}`, { waitUntil: "domcontentloaded" });

  // Click the "Pricing question" theme — only David Park's row should remain
  const pricingPill = page.locator(
    "[data-theme-pill][data-theme-label='Pricing question']",
  );
  await pricingPill.click();

  await expect(page.locator("[data-responder-row]")).toHaveCount(1);
  await expect(page.locator("[data-responder-row]")).toHaveAttribute(
    "data-email",
    "david@helix.example",
  );

  // Click "All" to clear the filter
  await page.locator("[data-theme-pill][data-theme-label='All']").click();
  await expect(page.locator("[data-responder-row]")).toHaveCount(4);
});

test("selecting hot leads shows bulk action bar", async ({ page }) => {
  await page.goto(`/email/campaigns/${SLUG}`, { waitUntil: "domcontentloaded" });

  // Bulk bar should not be visible initially
  await expect(page.locator("[data-bulk-action-bar]")).toHaveCount(0);

  // Select Sarah (Hot) and David (Hot)
  await page
    .locator("[data-responder-row][data-email='sarah@acme.example'] [data-responder-checkbox]")
    .check();
  await page
    .locator("[data-responder-row][data-email='david@helix.example'] [data-responder-checkbox]")
    .check();

  await expect(page.locator("[data-bulk-action-bar]")).toBeVisible();
  await expect(page.locator("[data-bulk-action-bar]")).toContainText("2 selected");
  await expect(page.locator("[data-bulk-action-bar]")).toContainText("2 hot leads");
});

// The View-from-Outbound navigation flow is intentionally covered by manual
// verification step #3 (in the spec) rather than e2e: the OutboundTab list
// hits Bedrock for AI summaries on every load, which makes the e2e timing
// brittle in environments without AWS creds. The wiring itself is a single
// `router.push('/email/campaigns/' + slug)` call in OutboundTab.tsx; the
// review page is exhaustively covered by the 3 tests above.
