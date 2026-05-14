/**
 * BUG_AUDIT #064 — the panel's "view all" link used to point at
 * /sessions, which doesn't exist (Sidebar test pins /sessions as a
 * DEAD_ROUTE). Pin the canonical destination so a future "let's
 * shorten the route" refactor can't reintroduce the dead link.
 */
import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { RecentSessionsPanel } from "./RecentSessionsPanel";

test("RecentSessionsPanel view-all link points to the canonical history transcripts tab (#064)", () => {
  const { container } = render(<RecentSessionsPanel sessions={[]} />);
  const link = Array.from(container.querySelectorAll("a")).find((a) =>
    /view all/i.test(a.textContent ?? ""),
  );
  expect(link).toBeTruthy();
  expect(link!.getAttribute("href")).toBe("/history?tab=transcripts");
});
