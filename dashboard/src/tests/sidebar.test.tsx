import { test, expect, mock, beforeEach } from "bun:test";
import { render } from "@testing-library/react";

let __pathname = "/";
mock.module("next/navigation", () => ({
  usePathname: () => __pathname,
}));

import { Sidebar } from "../components/Sidebar";

// Canonical route order. The test pins both presence
// AND order so a regression that swaps a section's items, drops a route,
// or reintroduces a deleted one is caught immediately.
const EXPECTED_HREFS = [
  "/",            // workspace · Home
  "/leads",       // channels · Leads
  "/email",       // channels · Email
  "/linkedin",    // channels · LinkedIn
  "/x",           // channels · X
  "/voice",       // channels · Voice
  "/origami",     // channels · Origami
  "/knowledge",   // system · Knowledge
  "/history",     // system · History
  "/settings",    // system · Settings
  "/drafts",      // system · Drafts
];

const DEAD_ROUTES = ["/audit", "/sessions", "/schedule", "/actions"];

beforeEach(() => {
  __pathname = "/";
});

test("Sidebar renders exactly the canonical href list in order", () => {
  const { container } = render(<Sidebar />);
  const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  expect(hrefs).toEqual(EXPECTED_HREFS);
});

test("Sidebar nav hrefs are all unique (no accidental duplicates)", () => {
  const { container } = render(<Sidebar />);
  const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  expect(new Set(hrefs).size).toBe(hrefs.length);
});

test("Sidebar marks Home as active when pathname is / via data-active (not via styling class)", () => {
  __pathname = "/";
  const { container } = render(<Sidebar />);
  const links = Array.from(container.querySelectorAll("a"));
  const active = links.filter((a) => a.getAttribute("data-active") === "true");
  expect(active.length).toBe(1);
  expect(active[0]?.getAttribute("href")).toBe("/");
});

test("Sidebar marks /history as active for pathname /history", () => {
  __pathname = "/history";
  const { container } = render(<Sidebar />);
  const links = Array.from(container.querySelectorAll("a"));
  const active = links.filter((a) => a.getAttribute("data-active") === "true");
  expect(active.length).toBe(1);
  expect(active[0]?.getAttribute("href")).toBe("/history");
});

test("Sidebar marks /drafts as active for pathname /drafts", () => {
  __pathname = "/drafts";
  const { container } = render(<Sidebar />);
  const links = Array.from(container.querySelectorAll("a"));
  const active = links.filter((a) => a.getAttribute("data-active") === "true");
  expect(active.length).toBe(1);
  expect(active[0]?.getAttribute("href")).toBe("/drafts");
});

test("Sidebar marks /history as active for /history?tab=transcripts (path matches)", () => {
  __pathname = "/history";
  const { container } = render(<Sidebar />);
  // usePathname() returns the path without the query string, so /history
  // matches regardless of which tab is active. Pin that contract here.
  const active = container.querySelectorAll('a[data-active="true"]');
  expect(active.length).toBe(1);
});

test("Sidebar contains gateway status block at bottom", () => {
  const { container } = render(<Sidebar />);
  expect((container.textContent || "").toLowerCase()).toContain("gateway");
});

test("Sidebar renders three section labels (workspace / channels / system)", () => {
  const { container } = render(<Sidebar />);
  const txt = container.textContent || "";
  expect(txt).toContain("workspace");
  expect(txt).toContain("channels");
  expect(txt).toContain("system");
});

test("Sidebar does not link to any deleted route", () => {
  const { container } = render(<Sidebar />);
  const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  for (const dead of DEAD_ROUTES) {
    expect(hrefs).not.toContain(dead);
  }
});

test("Sidebar links to /history exactly once", () => {
  const { container } = render(<Sidebar />);
  const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  expect(hrefs.filter((h) => h === "/history").length).toBe(1);
});

// Plan D Task 18 — the existing tests pin nav presence and active state,
// but not the gateway poller's success/failure paths. Drive a successful
// /api/health response and assert the gateway block reflects it ("ok"
// status + non-empty port/latency/uptime).
test("Sidebar gateway block updates from a successful /api/health poll", async () => {
  const realFetch = globalThis.fetch;
  const realDocVis = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );
  // happy-dom defaults to "visible" — make sure the poll's
  // pauseWhenHidden branch doesn't suppress the first tick.
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ gateway: "connected", port: 4321, uptime: "1m" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  try {
    const { container, unmount } = render(<Sidebar />);
    // The poll fires synchronously on mount; flush microtasks.
    await new Promise((r) => setTimeout(r, 5));
    const text = (container.textContent ?? "").toLowerCase();
    expect(text).toContain("gateway");
    expect(text).toContain("ok");
    expect(text).toContain("4321");
    unmount();
  } finally {
    globalThis.fetch = realFetch;
    if (realDocVis) {
      Object.defineProperty(document, "visibilityState", realDocVis);
    }
  }
});
