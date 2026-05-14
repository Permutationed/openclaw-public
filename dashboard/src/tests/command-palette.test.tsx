import { test, expect, mock } from "bun:test";
import { render, screen, fireEvent } from "@testing-library/react";

mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    refresh: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  }),
  usePathname: () => "/",
}));

import { CommandPalette } from "../components/command/CommandPalette";

test("opens with ⌘K and shows commands grouped", () => {
  render(<CommandPalette />);
  // Initially closed
  expect(screen.queryByPlaceholderText(/Type to filter/i)).toBeNull();

  // Open via ⌘K
  fireEvent.keyDown(window, { key: "k", metaKey: true });

  expect(screen.getByPlaceholderText(/Type to filter/i)).toBeTruthy();
  expect(screen.getByText("Quick actions")).toBeTruthy();
  expect(screen.getByText("Pages")).toBeTruthy();
});

test("filters as user types", () => {
  render(<CommandPalette />);
  fireEvent.keyDown(window, { key: "k", metaKey: true });

  const input = screen.getByPlaceholderText(/Type to filter/i) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "linkedin" } });

  expect(screen.queryByText("Home")).toBeNull(); // filtered out
  expect(screen.getAllByText(/LinkedIn/i).length).toBeGreaterThan(0);
});
