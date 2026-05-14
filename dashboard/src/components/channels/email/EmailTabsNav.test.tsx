import { test, expect, mock } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { EmailTabsNav, type EmailTabKey } from "./EmailTabsNav";

test("EmailTabsNav renders both tabs with their labels", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs.length).toBe(2);
  const text = tabs.map((t) => t.textContent ?? "");
  expect(text[0]).toContain("Important Inbox");
  expect(text[1]).toContain("Outbound");
});

test("EmailTabsNav shows count pill values for each tab", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={9}
      outboundCount={4}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs[0].textContent).toContain("9");
  expect(tabs[1].textContent).toContain("4");
});

test("EmailTabsNav marks the active tab via aria-selected=true", () => {
  const { container } = render(
    <EmailTabsNav
      active="outbound"
      inboxCount={0}
      outboundCount={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
  expect(selected.length).toBe(1);
  expect(selected[0].textContent).toContain("Outbound");
  const unselected = tabs.filter((t) => t.getAttribute("aria-selected") === "false");
  expect(unselected.length).toBe(1);
  expect(unselected[0].textContent).toContain("Important Inbox");
});

test("EmailTabsNav calls onChange with the tab key when an inactive tab is clicked", () => {
  const onChange = mock((_next: EmailTabKey) => {});
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={0}
      onChange={onChange}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  fireEvent.click(tabs[1]);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0]?.[0]).toBe("outbound");
});

test("EmailTabsNav calls onChange when the active tab is clicked (mirrors XTabsNav)", () => {
  const onChange = mock((_next: EmailTabKey) => {});
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={0}
      onChange={onChange}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  fireEvent.click(tabs[0]);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0]?.[0]).toBe("inbox");
});

function findPill(tab: Element): HTMLSpanElement {
  const spans = Array.from(tab.querySelectorAll("span")) as HTMLSpanElement[];
  const pill = spans.find((s) => s.className.includes("border-2"));
  if (!pill) throw new Error("count pill not found inside tab");
  return pill;
}

test("EmailTabsNav inbox pill uses bg-err when inboxCount > 0", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={3}
      outboundCount={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const pill = findPill(tabs[0]);
  expect(pill.className).toContain("bg-err");
});

test("EmailTabsNav inbox pill uses default variant when inboxCount === 0", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const pill = findPill(tabs[0]);
  expect(pill.className).not.toContain("bg-err");
  expect(pill.className).toContain("bg-surface");
});

test("EmailTabsNav outbound pill always uses default variant (never urgent)", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={12}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const pill = findPill(tabs[1]);
  expect(pill.className).not.toContain("bg-err");
  expect(pill.className).toContain("bg-surface");
});

test("EmailTabsNav is wrapped in a labeled tablist", () => {
  const { container } = render(
    <EmailTabsNav
      active="inbox"
      inboxCount={0}
      outboundCount={0}
      onChange={() => {}}
    />,
  );
  const tablist = container.querySelector('[role="tablist"]');
  expect(tablist).toBeTruthy();
  expect(tablist?.getAttribute("aria-label")).toBeTruthy();
});
