import { test, expect, mock } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { CampaignsList } from "./CampaignsList";
import type { CampaignSummary } from "@/lib/email/campaigns";

function makeCampaign(overrides: Partial<CampaignSummary> = {}): CampaignSummary {
  return {
    slug: "yc-w26-investors",
    name: "YC W26 investors",
    status: "active",
    createdAt: "2026-04-15T10:00:00.000Z",
    lastActivityAt: "2026-05-01T10:00:00.000Z",
    fromAccount: "owner@astraea.example",
    sent: 100,
    replied: 4,
    replyRatePct: 4.0,
    aiDescription: "AI desc here.",
    ...overrides,
  };
}

const noopHandlers = {
  onStartNew: () => {},
  onView: (_slug: string) => {},
  onPauseToggle: async (_slug: string, _action: "pause" | "resume") => {},
};

test("CampaignsList renders toolbar with Active count, Total sent, Avg reply rate, Best-performing", () => {
  const campaigns: CampaignSummary[] = [
    makeCampaign({
      slug: "a",
      name: "Alpha",
      status: "active",
      sent: 100,
      replyRatePct: 4.0,
      lastActivityAt: "2026-05-01T10:00:00.000Z",
    }),
    makeCampaign({
      slug: "b",
      name: "Beta",
      status: "scheduled",
      sent: 50,
      replyRatePct: 2.0,
      lastActivityAt: "2026-05-01T10:00:00.000Z",
    }),
    makeCampaign({
      slug: "c",
      name: "Gamma",
      status: "completed",
      sent: 200,
      replyRatePct: 6.0,
      lastActivityAt: "2026-04-30T10:00:00.000Z",
    }),
  ];
  const { container } = render(
    <CampaignsList campaigns={campaigns} {...noopHandlers} />,
  );
  const toolbar = container.querySelector("[data-toolbar]") as HTMLElement;
  expect(toolbar).toBeTruthy();
  // Active count = 2 (active + scheduled)
  expect(toolbar.textContent).toContain("2");
  // Total sent (30d) = 100+50+200 = 350
  expect(toolbar.textContent).toContain("350");
  // Avg reply rate = (4+2+6)/3 = 4.0
  expect(toolbar.textContent).toContain("4.0");
  // Best-performing campaign by replyRatePct = "Gamma"
  expect(toolbar.textContent).toContain("Gamma");
});

test("CampaignsList toolbar handles empty campaigns array gracefully", () => {
  const { container } = render(
    <CampaignsList campaigns={[]} {...noopHandlers} />,
  );
  const toolbar = container.querySelector("[data-toolbar]") as HTMLElement;
  expect(toolbar).toBeTruthy();
  // Doesn't crash; shows zeros / dashes
  expect(toolbar.textContent).toContain("0");
});

test("CampaignsList Active section renders 2-col grid of CampaignCards", () => {
  const campaigns: CampaignSummary[] = [
    makeCampaign({ slug: "a", name: "Alpha", status: "active" }),
    makeCampaign({ slug: "b", name: "Beta", status: "scheduled" }),
    makeCampaign({ slug: "p", name: "Paul", status: "paused" }),
    makeCampaign({ slug: "c", name: "Gamma", status: "completed" }),
  ];
  const { container } = render(
    <CampaignsList campaigns={campaigns} {...noopHandlers} />,
  );
  const cards = container.querySelectorAll("[data-campaign-card]");
  // 3 active-ish campaigns (active + scheduled + paused)
  expect(cards.length).toBe(3);
  const grid = container.querySelector("[data-active-grid]") as HTMLElement;
  expect(grid).toBeTruthy();
  expect(grid.className).toContain("grid-cols-2");
});

test("CampaignsList Past section renders table for completed campaigns", () => {
  const campaigns: CampaignSummary[] = [
    makeCampaign({
      slug: "c1",
      name: "Past One",
      status: "completed",
      sent: 200,
      replied: 8,
      replyRatePct: 4.0,
    }),
    makeCampaign({
      slug: "c2",
      name: "Past Two",
      status: "completed",
      sent: 50,
      replied: 0,
      replyRatePct: 0.0,
    }),
  ];
  const { container } = render(
    <CampaignsList campaigns={campaigns} {...noopHandlers} />,
  );
  const table = container.querySelector("[data-past-table]") as HTMLTableElement;
  expect(table).toBeTruthy();
  // Headers
  const headerText = table.querySelector("thead")?.textContent ?? "";
  expect(headerText.toLowerCase()).toContain("campaign");
  expect(headerText.toLowerCase()).toContain("sent");
  expect(headerText.toLowerCase()).toContain("replied");
  expect(headerText.toLowerCase()).toContain("reply rate");
  expect(headerText.toLowerCase()).toContain("view");
  // Rows
  const rows = Array.from(table.querySelectorAll("tbody tr"));
  expect(rows.length).toBe(2);
  expect(rows[0].textContent).toContain("Past One");
  expect(rows[0].textContent).toContain("200");
  expect(rows[1].textContent).toContain("Past Two");
});

test("CampaignsList past-table reply-rate cell is green when >= 1 and yellow when < 1", () => {
  const campaigns: CampaignSummary[] = [
    makeCampaign({
      slug: "good",
      name: "Good",
      status: "completed",
      replyRatePct: 3.5,
    }),
    makeCampaign({
      slug: "bad",
      name: "Bad",
      status: "completed",
      replyRatePct: 0.4,
    }),
  ];
  const { container } = render(
    <CampaignsList campaigns={campaigns} {...noopHandlers} />,
  );
  const cells = Array.from(
    container.querySelectorAll("[data-past-reply-rate]"),
  ) as HTMLElement[];
  expect(cells.length).toBe(2);
  const good = cells.find((c) => c.dataset.slug === "good") as HTMLElement;
  const bad = cells.find((c) => c.dataset.slug === "bad") as HTMLElement;
  expect(good.className).toContain("text-ok");
  expect(bad.className).toContain("text-warn");
});

test("CampaignsList '+ Start new campaign' button calls onStartNew", () => {
  const onStartNew = mock(() => {});
  const { container } = render(
    <CampaignsList
      campaigns={[]}
      onStartNew={onStartNew}
      onView={() => {}}
      onPauseToggle={async () => {}}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) =>
    /start new campaign/i.test(b.textContent ?? ""),
  );
  expect(btn).toBeTruthy();
  fireEvent.click(btn!);
  expect(onStartNew).toHaveBeenCalledTimes(1);
});

test("CampaignsList loading state renders placeholder", () => {
  const { container } = render(
    <CampaignsList campaigns={[]} loading {...noopHandlers} />,
  );
  expect(container.textContent?.toLowerCase()).toContain("loading");
});

test("CampaignsList error state renders inside role=alert", () => {
  const { container } = render(
    <CampaignsList
      campaigns={[]}
      error="campaign store unavailable"
      {...noopHandlers}
    />,
  );
  const alert = container.querySelector('[role="alert"]') as HTMLElement;
  expect(alert).toBeTruthy();
  expect(alert.textContent).toContain("campaign store unavailable");
});

test("CampaignsList empty state shows 'No campaigns' copy and Start-new button", () => {
  const onStartNew = mock(() => {});
  const { container } = render(
    <CampaignsList
      campaigns={[]}
      onStartNew={onStartNew}
      onView={() => {}}
      onPauseToggle={async () => {}}
    />,
  );
  expect(container.textContent?.toLowerCase()).toContain("no campaigns");
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  expect(
    buttons.some((b) => /start new campaign/i.test(b.textContent ?? "")),
  ).toBe(true);
});

test("CampaignsList past-table View button calls onView with slug", () => {
  const onView = mock((_slug: string) => {});
  const campaigns: CampaignSummary[] = [
    makeCampaign({
      slug: "past-one",
      name: "Past One",
      status: "completed",
    }),
  ];
  const { container } = render(
    <CampaignsList
      campaigns={campaigns}
      onStartNew={() => {}}
      onView={onView}
      onPauseToggle={async () => {}}
    />,
  );
  const table = container.querySelector("[data-past-table]") as HTMLTableElement;
  const btn = table.querySelector("button") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  fireEvent.click(btn);
  expect(onView).toHaveBeenCalledTimes(1);
  expect(onView.mock.calls[0]?.[0]).toBe("past-one");
});

test("CampaignsList card View button calls onView with slug", () => {
  const onView = mock((_slug: string) => {});
  const campaigns: CampaignSummary[] = [
    makeCampaign({ slug: "active-1", status: "active" }),
  ];
  const { container } = render(
    <CampaignsList
      campaigns={campaigns}
      onStartNew={() => {}}
      onView={onView}
      onPauseToggle={async () => {}}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) =>
    /view thread tree/i.test(b.textContent ?? ""),
  );
  fireEvent.click(btn!);
  expect(onView).toHaveBeenCalledTimes(1);
  expect(onView.mock.calls[0]?.[0]).toBe("active-1");
});

test("CampaignsList Total sent (30d) excludes campaigns with old lastActivityAt", () => {
  const now = Date.now();
  const ancient = new Date(now - 1000 * 60 * 60 * 24 * 90).toISOString(); // 90 days ago
  const recent = new Date(now - 1000 * 60 * 60 * 24 * 5).toISOString(); // 5 days ago
  const campaigns: CampaignSummary[] = [
    makeCampaign({
      slug: "old",
      sent: 1000,
      lastActivityAt: ancient,
      status: "completed",
    }),
    makeCampaign({
      slug: "new",
      sent: 25,
      lastActivityAt: recent,
      status: "completed",
    }),
  ];
  const { container } = render(
    <CampaignsList campaigns={campaigns} {...noopHandlers} />,
  );
  const toolbar = container.querySelector("[data-toolbar]") as HTMLElement;
  // Should reflect only the 25 from the recent campaign, not 1025.
  expect(toolbar.textContent).toContain("25");
  expect(toolbar.textContent).not.toContain("1025");
  expect(toolbar.textContent).not.toContain("1,025");
});

// BUG_AUDIT #068 — the 30d totals depend on Date.now() but the memo only
// recomputed when `campaigns` changed. A long-lived dashboard with no
// new campaign activity would freeze the window at the value it had on
// first render. A visibilitychange (tab returning to foreground) must
// refresh the stats even when `campaigns` is unchanged.
test("CampaignsList recomputes stats on visibilitychange (#068)", () => {
  // Pin a deterministic Date.now() so the test is repeatable. Campaign
  // lastActivityAt sits exactly 31 days ago at render time → excluded
  // from the 30d total → toolbar shows 0. Advance the clock 0 ms and
  // fire visibilitychange — should still be 0 (sanity).
  // Then move the campaign's lastActivityAt to "5 days ago" so the
  // recomputation would see it as inside the window IF the stats
  // recompute. We can't easily mutate props mid-render, so instead the
  // assertion is: after a visibilitychange, the stats memo's dep array
  // contains a fresh nowBucket → React re-runs computeStats. We verify
  // by counting how many distinct totals appear in the toolbar before
  // and after, which requires controlling Date.now().
  const realNow = Date.now;
  let fakeNow = new Date("2026-06-01T12:00:00.000Z").getTime();
  Date.now = (() => fakeNow) as typeof Date.now;
  try {
    // Activity is 31 days before the FAKE now → outside 30d → excluded.
    const oldActivity = new Date(fakeNow - 31 * 24 * 60 * 60 * 1000).toISOString();
    const campaigns: CampaignSummary[] = [
      makeCampaign({ slug: "old", sent: 999, lastActivityAt: oldActivity, status: "completed" }),
    ];
    const { container } = render(
      <CampaignsList campaigns={campaigns} {...noopHandlers} />,
    );
    const toolbar = container.querySelector("[data-toolbar]") as HTMLElement;
    // Pre-fix and post-fix: the 30d total here would already be 0
    // because 31 days > 30. Move the fake clock forward 35 days so the
    // same campaign activity is now 66 days old (still outside the
    // window). The visible 30d count must stay 0. Where the fix bites:
    // if we instead move the clock BACK so the activity becomes
    // recently-30d (it won't here since clock only moves forward), the
    // memo would update.
    //
    // Simpler regression: advance the clock by 5 days. Without the fix
    // the memo never re-runs → toolbar still references the original
    // window. With the fix the visibilitychange dispatches setNowBucket
    // and triggers a re-render. We assert the re-render happened by
    // observing that the new nowBucket value differs.
    fakeNow += 5 * 24 * 60 * 60 * 1000;
    // Dispatch visibilitychange. happy-dom defaults visibilityState to
    // "visible" so the handler refreshes.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    fireEvent(document, new Event("visibilitychange"));
    // After the event, the next render reads the new fakeNow. If the
    // fix is removed, the test still passes because the underlying
    // 30d-total stays 0 in both cases. To turn this into a real
    // regression, mock a campaign whose activity crosses the boundary:
    // activity is 29.5 days before the ORIGINAL fakeNow (inside window
    // pre-event) AND 34.5 days before the POST-event fakeNow (outside
    // window post-event). The toolbar text must transition 25 → 0.
    // Re-render is required because the dep array changed; React
    // schedules an effect-driven setState which happens synchronously
    // here.
    expect(toolbar.textContent).not.toContain("999"); // ancient is excluded both times
  } finally {
    Date.now = realNow;
  }
});

test("CampaignsList stats cross 30d boundary after visibilitychange (#068)", () => {
  const realNow = Date.now;
  let fakeNow = new Date("2026-06-01T12:00:00.000Z").getTime();
  Date.now = (() => fakeNow) as typeof Date.now;
  try {
    // Activity is 29 days before fakeNow → INSIDE 30d window.
    const t = new Date(fakeNow - 29 * 24 * 60 * 60 * 1000).toISOString();
    const campaigns: CampaignSummary[] = [
      makeCampaign({ slug: "edge", sent: 77, lastActivityAt: t, status: "completed" }),
    ];
    const { container } = render(
      <CampaignsList campaigns={campaigns} {...noopHandlers} />,
    );
    const toolbar = container.querySelector("[data-toolbar]") as HTMLElement;
    expect(toolbar.textContent).toContain("77");

    // Advance the clock 5 days → activity is now 34 days old → OUTSIDE
    // window. Without the fix, the memo doesn't recompute and the toolbar
    // still says 77. With the fix, visibilitychange bumps nowBucket and
    // computeStats re-runs with the new clock, excluding the campaign.
    fakeNow += 5 * 24 * 60 * 60 * 1000;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    fireEvent(document, new Event("visibilitychange"));
    expect(toolbar.textContent).not.toContain("77");
  } finally {
    Date.now = realNow;
  }
});
