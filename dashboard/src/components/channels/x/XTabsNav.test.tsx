import { test, expect, mock } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { XTabsNav, type XTabKey } from "./XTabsNav";

test("XTabsNav renders all three tabs with their labels", () => {
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs.length).toBe(3);
  const text = tabs.map((t) => t.textContent ?? "");
  expect(text[0]).toContain("Knowledge Base");
  expect(text[1]).toContain("Posting Queue");
  expect(text[2]).toContain("Replies");
});

test("XTabsNav shows count pill values for each tab", () => {
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={7}
      queueCount={3}
      repliesAwaiting={5}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs[0].textContent).toContain("7");
  expect(tabs[1].textContent).toContain("3");
  expect(tabs[2].textContent).toContain("5");
});

test("XTabsNav marks the active tab via aria-selected=true", () => {
  const { container } = render(
    <XTabsNav
      active="queue"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
  expect(selected.length).toBe(1);
  expect(selected[0].textContent).toContain("Posting Queue");
});

test("XTabsNav calls onChange with the tab key when a tab is clicked", () => {
  const onChange = mock((_next: XTabKey) => {});
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={0}
      onChange={onChange}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
  fireEvent.click(tabs[1]);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0]?.[0]).toBe("queue");
  fireEvent.click(tabs[2]);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(onChange.mock.calls[1]?.[0]).toBe("replies");
});

function findPill(tab: Element): HTMLSpanElement {
  const spans = Array.from(tab.querySelectorAll("span")) as HTMLSpanElement[];
  const pill = spans.find((s) => s.className.includes("border-2"));
  if (!pill) throw new Error("count pill not found inside tab");
  return pill;
}

test("XTabsNav replies pill uses bg-err when repliesAwaiting > 0", () => {
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={4}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const pill = findPill(tabs[2]);
  expect(pill.className).toContain("bg-err");
});

test("XTabsNav replies pill does NOT use bg-err when repliesAwaiting is 0", () => {
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={0}
      onChange={() => {}}
    />,
  );
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  const pill = findPill(tabs[2]);
  expect(pill.className).not.toContain("bg-err");
  expect(pill.className).toContain("bg-surface");
});

test("XTabsNav is wrapped in a labeled tablist", () => {
  const { container } = render(
    <XTabsNav
      active="kb"
      kbCount={0}
      queueCount={0}
      repliesAwaiting={0}
      onChange={() => {}}
    />,
  );
  const tablist = container.querySelector('[role="tablist"]');
  expect(tablist).toBeTruthy();
  expect(tablist?.getAttribute("aria-label")).toBeTruthy();
});
