import { test, expect } from "bun:test";
import { ALL_COMMANDS } from "../components/command/commandRegistry";
import { formatLeadForTelegram } from "../lib/leads/telegram-notify";
import { FLOWS } from "../lib/flows/registry";

const DEAD_ROUTES = ["/sessions", "/actions", "/audit", "/schedule"];

test("commandRegistry has no commands pointing at deleted routes", () => {
  for (const cmd of ALL_COMMANDS) {
    if (!cmd.href) continue;
    const path = cmd.href.split("?")[0];
    expect(DEAD_ROUTES).not.toContain(path);
  }
});

test("commandRegistry has at least one command landing on /history", () => {
  const histories = ALL_COMMANDS.filter((c) => c.href?.startsWith("/history"));
  expect(histories.length).toBeGreaterThan(0);
});

test("commandRegistry has a Leads command that lands on /leads", () => {
  const leads = ALL_COMMANDS.find((c) => c.id === "go-leads");
  expect(leads?.href).toBe("/leads");
});

test("commandRegistry has unique ids", () => {
  const ids = ALL_COMMANDS.map((c) => c.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("commandRegistry has unique keyboard hints (when present)", () => {
  const hints = ALL_COMMANDS.map((c) => c.hint).filter(
    (h): h is string => typeof h === "string" && h.length > 0,
  );
  expect(new Set(hints).size).toBe(hints.length);
});

test("flow registry descriptions reference no deleted routes", () => {
  // The descriptions are surfaced to users via AutomationsCard and to the
  // chat brain via /api/flows/registry → SYSTEM_PROMPT, so stale paths leak
  // into both UIs.
  for (const [name, flow] of Object.entries(FLOWS)) {
    for (const dead of DEAD_ROUTES) {
      expect(flow.description, `flow ${name} description references ${dead}`).not.toContain(dead);
    }
  }
});

test("formatLeadForTelegram references /email, not /leads", () => {
  const now = new Date().toISOString();
  const msg = formatLeadForTelegram({
    id: "x",
    outlookMessageId: "m",
    outlookThreadId: null,
    receivedAt: now,
    fromName: "X",
    fromEmail: "x@y.com",
    fromDomain: "y.com",
    toEmails: ["owner@astraea.example"],
    subject: "hi",
    bodyText: "body",
    category: "investor",
    confidence: 0.9,
    rationale: "test",
    draftReply: null,
    enrichmentJson: null,
    action: "pending",
    actedAt: null,
    sentMessageId: null,
    createdAt: now,
  });
  expect(msg).toContain("/email");
  expect(msg).not.toMatch(/Open\s+\/leads\b/);
});
