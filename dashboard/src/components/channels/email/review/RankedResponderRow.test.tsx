/**
 * BUG_AUDIT #069 — the "View thread" button used to console.info and do
 * nothing visible. Until a /email/threads/[id] route exists and the
 * responder payload carries a threadId, the button must render disabled
 * with a "not yet available" title so operators don't think the click
 * was lost.
 */
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { RankedResponderRow } from "./RankedResponderRow";
import type { CampaignReviewResponder } from "@/lib/email/campaign-review";

const RESPONDER: CampaignReviewResponder = {
  email: "alice@example.com",
  name: "Alice Example",
  company: "Acme",
  role: "VP",
  score: "warm",
  intentTags: [],
  themeLabel: "interested",
  rationale: "Wants a demo",
  replyExcerpt: "Sounds good",
  receivedAt: "2026-05-01T00:00:00.000Z",
};

test("RankedResponderRow View thread button is disabled with an explanatory title (#069)", () => {
  const { container } = render(
    <RankedResponderRow
      slug="yc-w26"
      responder={RESPONDER}
      selected={false}
      onToggleSelected={() => {}}
    />,
  );
  const btn = container.querySelector(
    'button[data-testid="view-thread"]',
  ) as HTMLButtonElement | null;
  expect(btn).not.toBeNull();
  expect(btn!.disabled).toBe(true);
  expect(btn!.getAttribute("title")).toBe("Thread view not yet available");
});
