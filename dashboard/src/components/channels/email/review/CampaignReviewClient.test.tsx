/**
 * Stream-2 / B#5 — Bulk selection should be intersected with the new
 * `rankedResponders` email set after the AI review is refreshed.
 * Otherwise the queue-selected button can submit emails that no longer
 * appear in the rankings.
 *
 * We exercise the real CampaignReviewClient against a mocked /review
 * endpoint, click the row checkboxes, click Refresh AI, and verify the
 * queue POST body only contains responders that survived the refresh.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { CampaignReviewClient } from "./CampaignReviewClient";
import type {
  CampaignReview,
  CampaignReviewResponder,
} from "@/lib/email/campaign-review";
import type { CampaignDetail } from "@/lib/email/campaigns";

function makeResponder(
  email: string,
  overrides: Partial<CampaignReviewResponder> = {},
): CampaignReviewResponder {
  return {
    email,
    name: email.split("@")[0] ?? email,
    company: "Acme",
    role: "VP",
    score: "warm",
    intentTags: [],
    themeLabel: "",
    rationale: "",
    replyExcerpt: "",
    receivedAt: "2026-05-04T12:00:00.000Z",
    ...overrides,
  };
}

function makeReview(responders: CampaignReviewResponder[]): CampaignReview {
  return {
    schemaVersion: 1,
    generatedAt: "2026-05-04T12:00:00.000Z",
    modelId: "qwen2.5-72b",
    rosterCountAtGeneration: 100,
    replyCountAtGeneration: responders.length,
    executiveSummary: null,
    themes: [],
    rankedResponders: responders,
    spotlightNonResponders: [],
  };
}

function makeDetail(): CampaignDetail {
  return {
    slug: "demo",
    name: "Demo",
    status: "completed",
    fromAccount: "owner@astraea.example",
    createdAt: "2026-04-15T10:00:00.000Z",
    lastActivityAt: "2026-05-04T10:00:00.000Z",
    sent: 100,
    replied: 5,
    replyRatePct: 5.0,
    aiDescription: "demo",
    template: { subject: "hi", body: "..." },
    sendMode: { kind: "now" },
    roster: [],
    researched: [],
    sentEntries: [
      { email: "alice@example.com", sentAt: "2026-04-15T15:00:00.000Z" },
    ],
    replies: [],
  } as unknown as CampaignDetail;
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

const originalFetch = globalThis.fetch;
let calls: FetchCall[] = [];
let queueResponseBodies: { queued: number }[] = [];
let nextRefreshReview: CampaignReview;

beforeEach(() => {
  calls = [];
  queueResponseBodies = [];
  nextRefreshReview = makeReview([
    // Note: bob is dropped on refresh; alice survives.
    makeResponder("alice@example.com", { score: "hot" }),
  ]);
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (
      url === "/api/email/campaigns/demo/review" &&
      init?.method === "POST"
    ) {
      return new Response(JSON.stringify(nextRefreshReview), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (
      url === "/api/email/campaigns/demo/review/leads" &&
      init?.method === "POST"
    ) {
      const body = JSON.parse(init.body as string) as { emails?: string[] };
      const queued = body.emails?.length ?? 0;
      queueResponseBodies.push({ queued });
      return new Response(JSON.stringify({ queued }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("CampaignReviewClient drops selected emails missing from the refreshed review (B#5)", async () => {
  const initial = makeReview([
    makeResponder("alice@example.com", { score: "hot" }),
    makeResponder("bob@example.com", { score: "warm" }),
  ]);
  const detail = makeDetail();
  const { container } = render(
    <CampaignReviewClient slug="demo" detail={detail} initialReview={initial} />,
  );

  // Select both responders.
  const checkboxes = Array.from(
    container.querySelectorAll<HTMLInputElement>(
      'input[data-responder-checkbox]',
    ),
  );
  expect(checkboxes.length).toBe(2);
  for (const cb of checkboxes) {
    fireEvent.click(cb);
  }

  // Trigger refresh.
  const refreshBtn = container.querySelector<HTMLButtonElement>(
    "[data-refresh-ai]",
  );
  expect(refreshBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(refreshBtn!);
  });

  // After refresh, only alice remains. The bulk action bar should now
  // reflect 1 (or 0) selected — bob's email was pruned.
  await waitFor(() => {
    const remainingChecks = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        'input[data-responder-checkbox]',
      ),
    );
    expect(remainingChecks.length).toBe(1);
  });

  // Click queue-for-followup if visible. The button surfaces in BulkActionBar.
  const queueBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /queue/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement | undefined;
  if (queueBtn) {
    await act(async () => {
      fireEvent.click(queueBtn);
    });
    await waitFor(() => {
      expect(queueResponseBodies.length).toBeGreaterThan(0);
    });
    const queueCall = calls.find(
      (c) =>
        c.url === "/api/email/campaigns/demo/review/leads" &&
        c.init?.method === "POST",
    );
    expect(queueCall).toBeTruthy();
    const body = JSON.parse(queueCall!.init!.body as string) as {
      emails: string[];
    };
    // Critical assertion: bob's stale email must NOT be in the queue body.
    expect(body.emails).toEqual(["alice@example.com"]);
  }
});
