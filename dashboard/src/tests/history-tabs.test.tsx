import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { HistoryTabs } from "../components/history/HistoryTabs";

test("HistoryTabs renders exactly three tabs", () => {
  const { container } = render(<HistoryTabs active="events" />);
  const links = container.querySelectorAll("a");
  expect(links.length).toBe(3);
});

test("HistoryTabs hrefs are events=/history (canonical), transcripts and schedule are query-suffixed", () => {
  const { container } = render(<HistoryTabs active="events" />);
  const links = Array.from(container.querySelectorAll("a"));
  const hrefs = links.map((a) => a.getAttribute("href"));
  expect(hrefs).toEqual([
    "/history",
    "/history?tab=transcripts",
    "/history?tab=schedule",
  ]);
});

test("HistoryTabs marks exactly one tab active via data-active and aria-current", () => {
  const { container } = render(<HistoryTabs active="schedule" />);
  const dataActive = container.querySelectorAll('a[data-active="true"]');
  const ariaCurrent = container.querySelectorAll('a[aria-current="page"]');
  expect(dataActive.length).toBe(1);
  expect(ariaCurrent.length).toBe(1);
  expect(dataActive[0]?.getAttribute("href")).toBe("/history?tab=schedule");
  expect(ariaCurrent[0]?.getAttribute("href")).toBe("/history?tab=schedule");
});

test("HistoryTabs leaves inactive tabs without data-active or aria-current", () => {
  const { container } = render(<HistoryTabs active="events" />);
  const links = Array.from(container.querySelectorAll("a"));
  const inactive = links.filter((a) => a.getAttribute("href") !== "/history");
  expect(inactive.length).toBe(2);
  for (const a of inactive) {
    expect(a.getAttribute("data-active")).toBeNull();
    expect(a.getAttribute("aria-current")).toBeNull();
  }
});

test("HistoryTabs is wrapped in a labeled <nav> landmark", () => {
  const { container } = render(<HistoryTabs active="events" />);
  const nav = container.querySelector("nav");
  expect(nav).toBeTruthy();
  expect(nav?.getAttribute("aria-label")).toBe("History views");
});
