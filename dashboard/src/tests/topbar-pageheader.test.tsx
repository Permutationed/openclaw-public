import { test, expect, mock } from "bun:test";
import { render, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";

let __pathname = "/";
mock.module("next/navigation", () => ({
  usePathname: () => __pathname,
}));

import { TopBar } from "../components/TopBar";
import { PageHeader } from "../components/shell/PageHeader";

test("TopBar renders breadcrumb, cmd hint, and meta pills", () => {
  __pathname = "/history";
  const { container, getByText } = render(<TopBar />);
  // Breadcrumb is on the left
  expect(container.textContent).toContain("OpenClaw");
  expect(container.textContent).toContain("History");
  // Cmd hint with kbd elements
  const kbds = container.querySelectorAll("kbd");
  expect(kbds.length).toBeGreaterThanOrEqual(2);
  expect(getByText(/command palette/i)).toBeTruthy();
});

// BUG_AUDIT #063 — the mobile menu must mirror every route in the
// Sidebar via the shared NAV registry. A missing entry means a route
// that's reachable on desktop is unreachable on phone/tablet.
test("TopBar mobile menu mirrors every nav-config item (#063)", async () => {
  const { NAV_ITEMS } = await import("../components/nav-config");
  __pathname = "/";
  const { container } = render(<TopBar />);
  const mobileNav = container.querySelector(
    '[data-testid="mobile-nav-menu"]',
  ) as HTMLElement | null;
  expect(mobileNav).not.toBeNull();
  const hrefs = Array.from(mobileNav!.querySelectorAll("a")).map((a) =>
    a.getAttribute("href"),
  );
  // The mobile menu enumerates every nav item, in order, with no extras
  // and no drops.
  expect(hrefs).toEqual(NAV_ITEMS.map((i) => i.href));
});

test("PageHeader renders eyebrow, title, subtitle when given", () => {
  const { getByText, container } = render(
    <PageHeader
      eyebrow="DASHBOARD"
      title="Welcome back"
      subtitle="Today's snapshot."
    />,
  );
  expect(getByText("DASHBOARD")).toBeTruthy();
  expect(getByText("Welcome back")).toBeTruthy();
  expect(getByText("Today's snapshot.")).toBeTruthy();
  // Eyebrow uses bg-accent
  const eyebrow = getByText("DASHBOARD") as HTMLElement;
  expect(eyebrow.className).toContain("bg-accent");
  // Title uses text-5xl
  const title = getByText("Welcome back") as HTMLElement;
  expect(title.className).toContain("text-5xl");
  // root element exists
  expect(container.firstElementChild).toBeTruthy();
});

test("PageHeader works without optional fields", () => {
  const { getByText, queryByText } = render(<PageHeader title="Just a title" />);
  expect(getByText("Just a title")).toBeTruthy();
  expect(queryByText(/eyebrow/i)).toBeNull();
});

// BUG-E-9: ensure the clock pill renders an empty placeholder during SSR /
// first render (no "--:--:--" flash) and only displays a live time after
// useEffect runs on the client.
test("TopBar clock renders empty placeholder during SSR (no '--:--:--' flash)", () => {
  __pathname = "/";
  const html = renderToString(<TopBar />);
  // SSR output must not contain the legacy dashed placeholder string.
  expect(html).not.toContain("--:--:--");
  // The clock pill is present in the SSR markup (matches the data-testid).
  expect(html).toContain('data-testid="topbar-clock"');
  // SSR markup must not contain a digit-formatted time (HH:MM:SS).
  expect(html).not.toMatch(/\d{2}:\d{2}:\d{2}/);
});

test("TopBar clock displays a live HH:MM:SS time after the mount effect runs", async () => {
  __pathname = "/";
  const { container } = render(<TopBar />);
  const pill = container.querySelector(
    '[data-testid="topbar-clock"]',
  ) as HTMLElement | null;
  expect(pill).toBeTruthy();
  // After useEffect runs, the pill text content matches HH:MM:SS.
  await waitFor(() => {
    expect(pill?.textContent ?? "").toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });
  // And the legacy dashed placeholder is never used.
  expect(pill?.textContent ?? "").not.toContain("--:--:--");
});
