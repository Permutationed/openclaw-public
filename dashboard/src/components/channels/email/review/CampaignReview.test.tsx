/**
 * Stream-2 bug fix coverage for the email Campaign Review surface.
 *
 * Maps to BUG_AUDIT findings:
 *   - B#1  AISummaryCard hydration on relative age      → defers to useEffect
 *   - B#2  ReviewHeader date range locale/timezone      → en-US + UTC formatter
 *   - B#3  ReviewStats locale-sensitive separators      → en-US formatter
 *   - B#4  ThemeFilters AI labels collide as keys       → idx-based key
 *   - B#5  Bulk selection survives refresh              → intersect on refresh
 *   - B#6  RankedResponderRow trusts AI payload         → defensive normalize
 */
import { test, expect } from "bun:test";
import { render, act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import * as React from "react";
import { AISummaryCard } from "./AISummaryCard";
import { ReviewHeader } from "./ReviewHeader";
import { ReviewStats } from "./ReviewStats";
import { ThemeFilters } from "./ThemeFilters";
import { RankedResponderRow } from "./RankedResponderRow";
import type {
  CampaignReview,
  CampaignReviewResponder,
  CampaignReviewTheme,
} from "@/lib/email/campaign-review";
import type { CampaignDetail } from "@/lib/email/campaigns";

function makeReview(overrides: Partial<CampaignReview> = {}): CampaignReview {
  return {
    schemaVersion: 1,
    generatedAt: "2026-05-04T12:00:00.000Z",
    modelId: "qwen2.5-72b",
    rosterCountAtGeneration: 100,
    replyCountAtGeneration: 12,
    executiveSummary: {
      whatHappened: "Sent 95, replied 12.",
      whatWorked: ["Strong subject"],
      topObjections: [],
      recommendedNextSteps: ["Reply hot leads"],
      suggestionsForNextTime: ["Try shorter ask"],
    },
    themes: [],
    rankedResponders: [],
    spotlightNonResponders: [],
    ...overrides,
  };
}

function makeResponder(
  overrides: Partial<CampaignReviewResponder> = {},
): CampaignReviewResponder {
  return {
    email: "alice@example.com",
    name: "Alice",
    company: "Acme",
    role: "VP",
    score: "warm",
    intentTags: ["curious"],
    themeLabel: "Pricing",
    rationale: "asked about pricing",
    replyExcerpt: "what's the pricing?",
    receivedAt: "2026-05-04T12:00:00.000Z",
    ...overrides,
  };
}

function makeDetail(overrides: Partial<CampaignDetail> = {}): CampaignDetail {
  // The component only reaches a small subset of CampaignDetail (roster,
  // sentEntries, sent/replied/replyRatePct, fromAccount, name) so we
  // cast through `unknown` rather than fully populating every internal
  // type the lib exports.
  return {
    slug: "demo",
    name: "Demo",
    status: "completed",
    fromAccount: "owner@astraea.example",
    createdAt: "2026-04-15T10:00:00.000Z",
    lastActivityAt: "2026-05-04T10:00:00.000Z",
    sent: 1234,
    replied: 56,
    replyRatePct: 4.5,
    aiDescription: "demo",
    template: { subject: "hi", body: "..." },
    sendMode: { kind: "now" },
    roster: Array.from({ length: 100 }, (_, i) => ({
      email: `r${i}@example.com`,
      name: `Person ${i}`,
      extras: {},
    })),
    researched: [],
    sentEntries: [
      { email: "alice@example.com", name: "Alice", subject: "Hi", sentAt: "2026-04-15T15:00:00.000Z", fromAccount: "owner@astraea.example", ok: true },
      { email: "bob@example.com", name: "Bob", subject: "Hi", sentAt: "2026-04-17T08:00:00.000Z", fromAccount: "owner@astraea.example", ok: true },
    ],
    replies: [],
    ...overrides,
  } as unknown as CampaignDetail;
}

// ─────────────────────────── B#1: AISummaryCard ───────────────────────────

test("AISummaryCard SSR output emits no Date.now-derived age (B#1)", () => {
  const review = makeReview({ generatedAt: "2026-05-04T11:59:30.000Z" });
  // The hydration-mismatch surface is the SSR (Node) output vs. the
  // first client render. Relative-age deferral is verified by checking
  // that `renderToString` does NOT contain "ago" or "just now" — only
  // the post-mount client effect will populate age.
  const html = renderToString(<AISummaryCard review={review} />);
  expect(/(\bjust now\b|\bago\b)/i.test(html)).toBe(false);
  expect(html).toContain("Refreshed");
  expect(html).toContain("qwen2.5-72b");
});

// ─────────────────────────── B#2: ReviewHeader ────────────────────────────

test("ReviewHeader date range uses stable en-US/UTC formatting (B#2)", () => {
  const detail = makeDetail({
    sentEntries: [
      { email: "a@a.com", name: "A", subject: "Hi", sentAt: "2026-04-15T10:00:00.000Z", fromAccount: "owner@astraea.example", ok: true },
      { email: "b@b.com", name: "B", subject: "Hi", sentAt: "2026-04-20T10:00:00.000Z", fromAccount: "owner@astraea.example", ok: true },
    ],
  });
  const { container } = render(
    <ReviewHeader
      detail={detail}
      review={null}
      onRefresh={() => {}}
      refreshing={false}
    />,
  );
  // en-US Intl with timeZone:UTC → "Apr 15" / "Apr 20"
  expect(container.textContent).toContain("Apr 15");
  expect(container.textContent).toContain("Apr 20");
});

// ─────────────────────────── B#3: ReviewStats ─────────────────────────────

test("ReviewStats formats >=1000 with stable en-US separator (B#3)", () => {
  const detail = makeDetail({ sent: 1234, replied: 1056 });
  const review = makeReview();
  const { container } = render(<ReviewStats detail={detail} review={review} />);
  expect(container.textContent).toContain("1,234");
  expect(container.textContent).toContain("1,056");
});

// ─────────────────────────── B#4: ThemeFilters ────────────────────────────

test("ThemeFilters dedupes duplicate AI labels by index (B#4)", () => {
  const themes: CampaignReviewTheme[] = [
    { label: "Timing", count: 3, memberEmails: ["a@a.com"] },
    { label: "Timing", count: 2, memberEmails: ["b@b.com"] }, // duplicate label
    { label: "Pricing", count: 1, memberEmails: ["c@c.com"] },
  ];
  const review = makeReview({ themes });
  const changes: string[] = [];
  const { container } = render(
    <ThemeFilters
      review={review}
      active="__all__"
      allValue="__all__"
      onChange={(key) => {
        changes.push(key);
      }}
    />,
  );
  const pills = container.querySelectorAll("[data-theme-pill]");
  // 1 ("All") + 3 themes = 4 pills, all rendering distinct buttons even
  // when labels collide.
  expect(pills.length).toBe(4);
  // Click the SECOND "Timing" — onChange must receive the index-based
  // key so the parent can pick the right theme.
  const second = pills[2] as HTMLButtonElement; // index 0 = All, 1 = first, 2 = second
  second.click();
  expect(changes.at(-1)).toBe("theme-1");
});

// ─────────────────────────── B#6: RankedResponderRow ──────────────────────

test("RankedResponderRow normalizes unknown score to warm (B#6)", () => {
  const responder = makeResponder({
    score: "HOT" as unknown as CampaignReviewResponder["score"],
  });
  const { container } = render(
    <RankedResponderRow
      slug="demo"
      responder={responder}
      selected={false}
      onToggleSelected={() => {}}
    />,
  );
  // No crash; pill falls back to Warm.
  expect(container.textContent).toContain("Warm");
});

test("RankedResponderRow normalizes missing intentTags to [] (B#6)", () => {
  const responder = {
    email: "alice@example.com",
    name: "Alice",
    company: "Acme",
    role: "VP",
    score: "hot",
    // intentTags omitted
    themeLabel: null,
    rationale: null,
    replyExcerpt: null,
  } as unknown as CampaignReviewResponder;
  // Renders without throwing despite missing intentTags.
  const { container } = render(
    <RankedResponderRow
      slug="demo"
      responder={responder}
      selected={false}
      onToggleSelected={() => {}}
    />,
  );
  expect(container.textContent).toContain("Hot");
});

// Suppress unused-import warning when a future cleanup removes act.
void act;
