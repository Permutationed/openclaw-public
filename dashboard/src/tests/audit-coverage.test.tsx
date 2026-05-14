import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { AUDIT_KINDS, AuditFilters } from "../components/audit/AuditFilters";

const REQUIRED_KINDS = [
  "email.notify",
  "email.queue",
  "email.ui",
  "email.ai_draft",
  "lead.send",
  "lead.discard",
  "lead.mute_add",
  "lead.sweep",
  "x.postiz_post",
  "x.browser_post",
  "x.reply",
  "li.connect",
  "li.acceptance_poll",
  "li.replies_sweep",
  "li.digest_sent",
  "li.dm",
  "li.post",
  "perm.detected",
  "perm.auto-allow",
  "perm.user-allow",
  "perm.user-deny",
  "perm.timeout-deny",
  "perm.anomaly-brake-tripped",
  "voice.huddle_join",
  "voice.willow_cmd",
];

test("AUDIT_KINDS catalog contains every required Phase 8 audit kind", () => {
  for (const kind of REQUIRED_KINDS) {
    expect((AUDIT_KINDS as readonly string[]).includes(kind)).toBe(true);
  }
});

test("AuditFilters renders a <select> option for each catalog kind", () => {
  const { container } = render(<AuditFilters />);
  const select = container.querySelector(
    "[data-testid='audit-kind-filter']",
  ) as HTMLSelectElement;
  expect(select).not.toBeNull();
  const optionValues = Array.from(select.querySelectorAll("option")).map(
    (o) => (o as HTMLOptionElement).value,
  );
  // First option is the empty "All kinds" sentinel.
  expect(optionValues[0]).toBe("");
  for (const kind of AUDIT_KINDS) {
    expect(optionValues).toContain(kind);
  }
});
