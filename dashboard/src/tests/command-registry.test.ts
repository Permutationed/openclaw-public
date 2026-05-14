import { test, expect } from "bun:test";
import { matchCommands, ALL_COMMANDS } from "../components/command/commandRegistry";

test("returns all commands when query is empty", () => {
  expect(matchCommands("", ALL_COMMANDS).length).toBe(ALL_COMMANDS.length);
});

test("ranks exact prefix above substring above fuzzy", () => {
  const result = matchCommands("send linkedin", ALL_COMMANDS);
  expect(result.length).toBeGreaterThan(0);
  expect(result[0].title.toLowerCase().startsWith("send linkedin")).toBe(true);
});

test("filters out non-matching commands", () => {
  const result = matchCommands("xyzzy", ALL_COMMANDS);
  expect(result.length).toBe(0);
});

test("fuzzy matches subsequence", () => {
  // "lkdn" should fuzzy-match "Send to LinkedIn DM…"
  const result = matchCommands("lkdn", ALL_COMMANDS);
  expect(result.some(c => c.title.toLowerCase().includes("linkedin"))).toBe(true);
});

// BUG_AUDIT #015: the "Leads" command at one point routed to /email.
// Pin the destination so the regression can't sneak back in.
test("Leads command navigates to /leads (BUG_AUDIT #015)", () => {
  const leads = ALL_COMMANDS.find((c) => c.id === "go-leads");
  expect(leads).toBeDefined();
  expect(leads?.title).toBe("Leads");
  expect(leads?.href).toBe("/leads");
});
