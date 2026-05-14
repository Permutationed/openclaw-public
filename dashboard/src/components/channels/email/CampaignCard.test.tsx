import { test, expect, mock } from "bun:test";
import { render, fireEvent, act } from "@testing-library/react";
import { CampaignCard } from "./CampaignCard";
import type { CampaignSummary } from "@/lib/email/campaigns";

function makeCampaign(overrides: Partial<CampaignSummary> = {}): CampaignSummary {
  return {
    slug: "yc-w26-investors",
    name: "YC W26 investors",
    status: "active",
    createdAt: "2026-04-15T10:00:00.000Z",
    lastActivityAt: "2026-05-01T10:00:00.000Z",
    fromAccount: "owner@astraea.example",
    sent: 120,
    replied: 4,
    replyRatePct: 3.3,
    aiDescription:
      "Cold outreach to YC Winter 2026 investors with a personalized intro.",
    ...overrides,
  };
}

const handlers = {
  onView: () => {},
  onPauseToggle: async () => {},
};

test("CampaignCard renders name, status, fromAccount, and AI description", () => {
  const campaign = makeCampaign();
  const { container } = render(
    <CampaignCard campaign={campaign} {...handlers} />,
  );
  expect(container.textContent).toContain("YC W26 investors");
  expect(container.textContent?.toLowerCase()).toContain("active");
  expect(container.textContent).toContain("owner@astraea.example");
  expect(container.textContent).toContain(
    "Cold outreach to YC Winter 2026 investors with a personalized intro.",
  );
});

test("CampaignCard renders 'Started' date from createdAt", () => {
  const campaign = makeCampaign({ createdAt: "2026-04-15T10:00:00.000Z" });
  const { container } = render(
    <CampaignCard campaign={campaign} {...handlers} />,
  );
  const expected = new Date("2026-04-15T10:00:00.000Z").toLocaleDateString();
  expect(container.textContent).toContain(expected);
});

test("CampaignCard renders Sent / Replied / Reply rate stats", () => {
  const campaign = makeCampaign({ sent: 120, replied: 4, replyRatePct: 3.3 });
  const { container } = render(
    <CampaignCard campaign={campaign} {...handlers} />,
  );
  expect(container.textContent).toContain("120");
  expect(container.textContent).toContain("4");
  expect(container.textContent?.toLowerCase()).toContain("sent");
  expect(container.textContent?.toLowerCase()).toContain("replied");
  expect(container.textContent?.toLowerCase()).toContain("reply rate");
  expect(container.textContent).toContain("3.3");
});

test("CampaignCard reply-rate cell uses green when replyRatePct >= 1", () => {
  const campaign = makeCampaign({ replyRatePct: 3.3 });
  const { container } = render(
    <CampaignCard campaign={campaign} {...handlers} />,
  );
  const cell = container.querySelector("[data-reply-rate-cell]") as HTMLElement;
  expect(cell).toBeTruthy();
  expect(cell.className).toContain("text-ok");
});

test("CampaignCard reply-rate cell uses yellow when replyRatePct < 1", () => {
  const campaign = makeCampaign({ replyRatePct: 0.5 });
  const { container } = render(
    <CampaignCard campaign={campaign} {...handlers} />,
  );
  const cell = container.querySelector("[data-reply-rate-cell]") as HTMLElement;
  expect(cell).toBeTruthy();
  expect(cell.className).toContain("text-warn");
});

test("CampaignCard 'View thread tree' button calls onView", () => {
  const onView = mock(() => {});
  const campaign = makeCampaign();
  const { container } = render(
    <CampaignCard
      campaign={campaign}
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
  expect(btn).toBeTruthy();
  fireEvent.click(btn!);
  expect(onView).toHaveBeenCalledTimes(1);
});

test("CampaignCard pause button shows 'Pause' for active and calls onPauseToggle", async () => {
  const onPauseToggle = mock(async () => {});
  const campaign = makeCampaign({ status: "active" });
  const { container } = render(
    <CampaignCard
      campaign={campaign}
      onView={() => {}}
      onPauseToggle={onPauseToggle}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /^pause$/i.test(b.textContent?.trim() ?? ""));
  expect(btn).toBeTruthy();
  await act(async () => {
    fireEvent.click(btn!);
  });
  expect(onPauseToggle).toHaveBeenCalledTimes(1);
});

test("CampaignCard pause button shows 'Resume' when status === 'paused'", async () => {
  const onPauseToggle = mock(async () => {});
  const campaign = makeCampaign({ status: "paused" });
  const { container } = render(
    <CampaignCard
      campaign={campaign}
      onView={() => {}}
      onPauseToggle={onPauseToggle}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /^resume$/i.test(b.textContent?.trim() ?? ""));
  expect(btn).toBeTruthy();
  await act(async () => {
    fireEvent.click(btn!);
  });
  expect(onPauseToggle).toHaveBeenCalledTimes(1);
});

test("CampaignCard 'Open in Outlook' visible when onOpenInOutlook provided", () => {
  const onOpenInOutlook = mock(() => {});
  const campaign = makeCampaign();
  const { container } = render(
    <CampaignCard
      campaign={campaign}
      onView={() => {}}
      onPauseToggle={async () => {}}
      onOpenInOutlook={onOpenInOutlook}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /open in outlook/i.test(b.textContent ?? ""));
  expect(btn).toBeTruthy();
  fireEvent.click(btn!);
  expect(onOpenInOutlook).toHaveBeenCalledTimes(1);
});

test("CampaignCard 'Open in Outlook' hidden when no onOpenInOutlook", () => {
  const { container } = render(
    <CampaignCard
      campaign={makeCampaign()}
      onView={() => {}}
      onPauseToggle={async () => {}}
    />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /open in outlook/i.test(b.textContent ?? ""));
  expect(btn).toBeUndefined();
});

test("CampaignCard status pill variant matches lifecycle (active=ok, scheduled=info, paused=warn, completed=default)", () => {
  for (const [status, expectedClass] of [
    ["active", "bg-ok"],
    ["scheduled", "bg-info"],
    ["paused", "bg-warn"],
    ["completed", "bg-surface"],
  ] as const) {
    const { container } = render(
      <CampaignCard
        campaign={makeCampaign({ status })}
        onView={() => {}}
        onPauseToggle={async () => {}}
      />,
    );
    const pill = container.querySelector(
      "[data-status-pill]",
    ) as HTMLSpanElement;
    expect(pill).toBeTruthy();
    expect(pill.className).toContain(expectedClass);
  }
});
