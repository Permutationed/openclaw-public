import { test, expect, mock, beforeEach } from "bun:test";
import { render, fireEvent } from "@testing-library/react";

// happy-dom doesn't ship a router; ChannelPageShell uses none directly.
// Keep tests minimal: render with a stub adapter and stub info that turns
// on tabs/rowAction/belowShell, then assert ARIA contract + interaction.

mock.module("next/navigation", () => ({
  usePathname: () => "/email",
}));

import { ChannelPageShell } from "../components/channels/ChannelPageShell";
import type {
  ChannelStaticInfo,
  InboxAdapter,
  InboxItem,
  InboxThread,
} from "../components/channels/types";

function makeAdapter(rows: InboxItem[]): InboxAdapter {
  return {
    list: async () => rows,
    getThread: async (): Promise<InboxThread | null> => null,
    reply: async () => ({ ok: true }),
  };
}

const baseInfo: ChannelStaticInfo = {
  channel: "email",
  label: "Email",
  connectionLabel: "stub",
  connected: true,
  inboxHeading: "Inbox",
  outboundHeading: "Auto-outbound",
  tabs: [
    { key: "pending", label: "Pending" },
    { key: "sent", label: "Sent" },
    { key: "discarded", label: "Discarded" },
  ],
  canAutoSend: false, // hide pacer chrome to keep the DOM small
};

beforeEach(() => {
  // Silence `setTimeout(setToast, 2500)` warnings from happy-dom.
});

test("ChannelPageShell tab strip uses ARIA tablist semantics", async () => {
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={makeAdapter([])} />,
  );
  // Wait for the initial load to settle.
  await new Promise((r) => setTimeout(r, 0));
  const tablist = container.querySelector('[role="tablist"]');
  expect(tablist).toBeTruthy();
  expect(tablist?.getAttribute("aria-label")).toBe("Email inbox");
  const tabs = container.querySelectorAll('[role="tab"]');
  expect(tabs.length).toBe(3);
});

test("ChannelPageShell active tab has aria-selected=true and tabIndex=0; others have aria-selected=false and tabIndex=-1", async () => {
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={makeAdapter([])} />,
  );
  await new Promise((r) => setTimeout(r, 0));
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
  expect(selected.length).toBe(1);
  expect(selected[0].textContent).toBe("Pending");
  expect((selected[0] as HTMLButtonElement).tabIndex).toBe(0);
  const other = tabs.filter((t) => t.getAttribute("aria-selected") !== "true");
  expect(other.length).toBe(2);
  for (const t of other) {
    expect((t as HTMLButtonElement).tabIndex).toBe(-1);
  }
});

test("ChannelPageShell ArrowRight on tablist moves selection to the next tab", async () => {
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={makeAdapter([])} />,
  );
  await new Promise((r) => setTimeout(r, 0));
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  expect(tabs[0].getAttribute("aria-selected")).toBe("true"); // Pending initially
  fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
  await new Promise((r) => setTimeout(r, 0));
  // After keypress: Sent should now be active.
  const refreshed = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  expect(refreshed[1].getAttribute("aria-selected")).toBe("true");
  expect(refreshed[1].textContent).toBe("Sent");
});

test("ChannelPageShell ArrowLeft on tablist wraps from first to last tab", async () => {
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={makeAdapter([])} />,
  );
  await new Promise((r) => setTimeout(r, 0));
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
  await new Promise((r) => setTimeout(r, 0));
  const refreshed = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  expect(refreshed[2].getAttribute("aria-selected")).toBe("true");
  expect(refreshed[2].textContent).toBe("Discarded");
});

test("ChannelPageShell ArrowRight moves DOM focus to the newly-selected tab", async () => {
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={makeAdapter([])} />,
  );
  await new Promise((r) => setTimeout(r, 0));
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  tabs[0].focus();
  expect(document.activeElement).toBe(tabs[0]);
  fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
  await new Promise((r) => setTimeout(r, 0));
  // Refresh the node list (React rerendered; but ref-attached buttons are
  // the same DOM nodes after re-render, so document.activeElement should
  // now be tabs[1]).
  const refreshed = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  expect(document.activeElement).toBe(refreshed[1]);
  expect(refreshed[1].getAttribute("aria-selected")).toBe("true");
});

test("ChannelPageShell with no tabs configured does not render a tablist", async () => {
  const { container } = render(
    <ChannelPageShell
      info={{ ...baseInfo, tabs: undefined }}
      inbox={makeAdapter([])}
    />,
  );
  await new Promise((r) => setTimeout(r, 0));
  expect(container.querySelector('[role="tablist"]')).toBeNull();
  expect(container.querySelectorAll('[role="tab"]').length).toBe(0);
});

test("ChannelPageShell stale loadInbox result is dropped after a newer tab change", async () => {
  // Slow `pending` resolves AFTER the user has switched to `sent`. The
  // bug was: stale `pending` rows would land in the `sent` view.
  let pendingResolve: ((rows: InboxItem[]) => void) | null = null;
  const slowPending: Promise<InboxItem[]> = new Promise((r) => {
    pendingResolve = r;
  });
  const sentRows: InboxItem[] = [
    {
      id: "sent-1",
      fromLabel: "Already Sent",
      preview: "sent",
      receivedAt: new Date().toISOString(),
    },
  ];
  let calls = 0;
  const racingAdapter: InboxAdapter = {
    list: async (tab) => {
      calls += 1;
      if (tab === "pending") return slowPending;
      return sentRows;
    },
    getThread: async () => null,
    reply: async () => ({ ok: true }),
  };
  const { container } = render(
    <ChannelPageShell info={baseInfo} inbox={racingAdapter} />,
  );
  // First call (pending) is in flight. Switch to Sent.
  await new Promise((r) => setTimeout(r, 0));
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  fireEvent.click(tabs[1]); // Sent
  // Wait for sent fetch to land.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  // Now resolve the slow pending request (which started under the
  // pending tab); the stale-token guard should drop it.
  const stalePendingRows: InboxItem[] = [
    {
      id: "pending-stale",
      fromLabel: "Stale Pending",
      preview: "stale",
      receivedAt: new Date().toISOString(),
    },
  ];
  pendingResolve!(stalePendingRows);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toBeGreaterThanOrEqual(2);
  // The visible inbox should show the Sent row, NOT the stale pending row.
  const text = container.textContent ?? "";
  expect(text).toContain("Already Sent");
  expect(text).not.toContain("Stale Pending");
});
