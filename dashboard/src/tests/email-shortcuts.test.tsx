import { test, expect } from "bun:test";
import { render, act } from "@testing-library/react";
import { EmailClient } from "../components/email/EmailClient";
import type { EmailRowData } from "../components/email/EmailRow";
import type { EmailThreadData } from "../components/email/EmailThread";

function dispatchKey(key: string, target?: EventTarget) {
  const evt = new KeyboardEvent("keydown", { key, bubbles: true });
  (target ?? window).dispatchEvent(evt);
}

const emails: EmailRowData[] = [
  { id: "t1", from: "alice@example.com", time: "10:00", subject: "Hello" },
];
const threadMap: Record<string, EmailThreadData> = {
  t1: {
    id: "t1",
    subject: "Hello",
    participants: "alice → josh",
    replyTo: ["alice@example.com"],
    messageCount: 1,
    startedAt: "2026-05-01T10:00:00Z",
    messages: [
      {
        id: "m1",
        from: "alice@example.com",
        meta: "2026-05-01T10:00:00Z",
        body: "Hi Josh — can we chat about Astraea?",
      },
    ],
  },
};

test("r focuses the reply textarea", () => {
  const { container } = render(
    <EmailClient emails={emails} threadMap={threadMap} defaultId="t1" />,
  );
  dispatchKey("r");
  const ta = container.querySelector("textarea") as HTMLTextAreaElement | null;
  expect(ta).not.toBeNull();
  expect(document.activeElement).toBe(ta);
});

test("f opens forward modal with forwarded body", () => {
  const { container } = render(
    <EmailClient emails={emails} threadMap={threadMap} defaultId="t1" />,
  );
  expect(
    document.querySelector("[data-testid='email-forward-modal']"),
  ).toBeNull();
  act(() => {
    dispatchKey("f");
  });
  const modal = document.querySelector("[data-testid='email-forward-modal']");
  expect(modal).not.toBeNull();
  // forward textarea is the last textarea in the document tree
  const textareas = container.querySelectorAll("textarea");
  const forwardTa = textareas[textareas.length - 1] as HTMLTextAreaElement;
  expect(forwardTa.value).toContain("---------- Forwarded message ----------");
  expect(forwardTa.value).toContain("From: alice@example.com");
  expect(forwardTa.value).toContain("Subject: Hello");
  expect(forwardTa.value).toContain("Hi Josh");
});

test("r/f no-op when an input is focused", () => {
  const { container } = render(
    <>
      <input data-testid="probe-input" />
      <EmailClient emails={emails} threadMap={threadMap} defaultId="t1" />
    </>,
  );
  const input = container.querySelector(
    "[data-testid='probe-input']",
  ) as HTMLInputElement;
  input.focus();
  expect(document.activeElement).toBe(input);
  dispatchKey("r", input);
  dispatchKey("f", input);
  expect(document.activeElement).toBe(input);
  const modal = container.querySelector(
    "[data-testid='email-forward-modal']",
  );
  expect(modal).toBeNull();
});
