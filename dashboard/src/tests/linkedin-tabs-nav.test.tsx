import { test, expect } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { LinkedInTabsNav } from "@/components/channels/linkedin/LinkedInTabsNav";

test("LinkedInTabsNav renders three tabs with the active one marked", () => {
  const { container } = render(
    <LinkedInTabsNav
      active="campaign"
      outgoingCount={47}
      dmsUnread={3}
      onChange={() => {}}
    />,
  );
  const html = container.innerHTML;
  expect(html).toContain("Start Campaign");
  expect(html).toContain("Current Outgoing");
  expect(html).toContain("DMs");
  expect(html).toContain("47");
  expect(html).toContain("3");
  expect(html).toContain('aria-selected="true"');
  // Exactly one tab is selected.
  const selected = container.querySelectorAll('[aria-selected="true"]');
  expect(selected.length).toBe(1);
  expect((selected[0] as HTMLElement).textContent ?? "").toContain(
    "Start Campaign",
  );
});

test("LinkedInTabsNav fires onChange with the clicked tab key", () => {
  const calls: string[] = [];
  const { getAllByRole } = render(
    <LinkedInTabsNav
      active="campaign"
      outgoingCount={0}
      dmsUnread={0}
      onChange={(k) => calls.push(k)}
    />,
  );
  const tabs = getAllByRole("tab") as HTMLElement[];
  expect(tabs.length).toBe(3);
  fireEvent.click(tabs[1]!); // Current Outgoing
  fireEvent.click(tabs[2]!); // DMs
  expect(calls).toEqual(["outgoing", "dms"]);
});

test("LinkedInTabsNav hides count badge when value is zero on outgoing/dms", () => {
  const { container } = render(
    <LinkedInTabsNav
      active="campaign"
      outgoingCount={0}
      dmsUnread={0}
      onChange={() => {}}
    />,
  );
  const html = container.innerHTML;
  // No "0" badges should appear — clutter-free when there's nothing to show.
  expect(html).not.toContain(">0<");
});
