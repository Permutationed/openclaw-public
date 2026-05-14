import { test, expect, mock } from "bun:test";
import { render, fireEvent, act } from "@testing-library/react";
import { ActiveDraftCard, type SendPayload } from "./ActiveDraftCard";
import type { DraftResponse } from "@/lib/email/draft-maker";

function makeDraft(overrides: Partial<DraftResponse> = {}): DraftResponse {
  return {
    to: "jane@acme.com",
    subject: "Re: Quick question",
    body: "Sure, happy to chat — Tuesday at 2pm works.",
    fromAccount: "owner@astraea.example",
    citations: [
      { source: "hyper", refKey: "ask", snippet: "Acme is a Series B biotech." },
      { source: "calendar", refKey: "free-slots", snippet: "Tue 2pm-2:30pm" },
    ],
    ...overrides,
  };
}

const handlers = {
  onClear: () => {},
  onRegenerate: async () => {},
  onSend: async (_p: SendPayload) => ({ ok: true }),
  onSaveDraft: async (_p: SendPayload) => ({ ok: true }),
};

test("ActiveDraftCard renders header, fields populated from draft", () => {
  const draft = makeDraft();
  const { container } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  expect(container.textContent).toContain("DRAFT READY");
  // FROM dropdown shows the draft.fromAccount
  const fromSelect = container.querySelector(
    'select[name="fromAccount"]',
  ) as HTMLSelectElement;
  expect(fromSelect).toBeTruthy();
  expect(fromSelect.value).toBe("owner@astraea.example");
  // TO input
  const toInput = container.querySelector(
    'input[name="to"]',
  ) as HTMLInputElement;
  expect(toInput.value).toBe("jane@acme.com");
  // Subject
  const subjInput = container.querySelector(
    'input[name="subject"]',
  ) as HTMLInputElement;
  expect(subjInput.value).toBe("Re: Quick question");
  // Body textarea
  const bodyTa = container.querySelector(
    'textarea[name="body"]',
  ) as HTMLTextAreaElement;
  expect(bodyTa.value).toContain("Tuesday at 2pm");
});

test("ActiveDraftCard renders accounts dropdown with the configured options", () => {
  const draft = makeDraft();
  const { container } = render(
    <ActiveDraftCard
      draft={draft}
      {...handlers}
      accounts={["a@x.com", "b@x.com", "owner@astraea.example"]}
    />,
  );
  const opts = Array.from(
    container.querySelectorAll('select[name="fromAccount"] option'),
  );
  const values = opts.map((o) => (o as HTMLOptionElement).value);
  expect(values).toContain("a@x.com");
  expect(values).toContain("b@x.com");
  expect(values).toContain("owner@astraea.example");
});

test("ActiveDraftCard '← New draft' button calls onClear", () => {
  const onClear = mock(() => {});
  const draft = makeDraft();
  const { getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} onClear={onClear} />,
  );
  const btn = getByRole("button", { name: /new draft/i });
  fireEvent.click(btn);
  expect(onClear).toHaveBeenCalledTimes(1);
});

test("ActiveDraftCard renders citation pills with their snippets", () => {
  const draft = makeDraft();
  const { container } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  const pills = Array.from(
    container.querySelectorAll('[data-citation-pill="true"]'),
  );
  expect(pills.length).toBe(2);
  const text = pills.map((p) => p.textContent ?? "").join(" ");
  expect(text.toLowerCase()).toContain("hyper");
  expect(text.toLowerCase()).toContain("calendar");
});

test("ActiveDraftCard editing TO/SUBJECT/BODY updates the values sent to onSend", async () => {
  const onSend = mock(async (_p: SendPayload) => ({ ok: true }));
  const draft = makeDraft();
  const { container, getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} onSend={onSend} />,
  );
  fireEvent.change(container.querySelector('input[name="to"]')!, {
    target: { value: "jane2@acme.com" },
  });
  fireEvent.change(container.querySelector('input[name="subject"]')!, {
    target: { value: "Updated subject" },
  });
  fireEvent.change(container.querySelector('textarea[name="body"]')!, {
    target: { value: "Updated body content." },
  });
  const sendBtn = getByRole("button", { name: /^send$/i });
  await act(async () => {
    fireEvent.click(sendBtn);
  });
  expect(onSend).toHaveBeenCalledTimes(1);
  const payload = onSend.mock.calls[0]?.[0] as SendPayload;
  expect(payload.to).toBe("jane2@acme.com");
  expect(payload.subject).toBe("Updated subject");
  expect(payload.body).toBe("Updated body content.");
  expect(payload.fromAccount).toBe("owner@astraea.example");
  expect(payload.sendMode).toEqual({ kind: "now" });
});

test("ActiveDraftCard 'Send' is disabled when 'to' is empty", () => {
  const draft = makeDraft({ to: "" });
  const { container, getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
  // Typing a valid 'to' enables it
  fireEvent.change(container.querySelector('input[name="to"]')!, {
    target: { value: "jane@acme.com" },
  });
  expect(sendBtn.disabled).toBe(false);
});

test("ActiveDraftCard 'Send' is disabled when 'subject' is empty", () => {
  const draft = makeDraft({ subject: "" });
  const { getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
});

test("ActiveDraftCard switching to 'Schedule' shows datetime picker and sends scheduled mode", async () => {
  const onSend = mock(async (_p: SendPayload) => ({ ok: true }));
  const draft = makeDraft();
  const { container, getByLabelText, getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} onSend={onSend} />,
  );
  // No datetime picker by default
  expect(container.querySelector('input[type="datetime-local"]')).toBeNull();

  // Select schedule radio
  const scheduleRadio = getByLabelText(/schedule/i) as HTMLInputElement;
  fireEvent.click(scheduleRadio);

  const dt = container.querySelector(
    'input[type="datetime-local"]',
  ) as HTMLInputElement;
  expect(dt).toBeTruthy();
  // Pick a future time (1 hour from now)
  const future = new Date(Date.now() + 60 * 60 * 1000);
  const isoLocal = future.toISOString().slice(0, 16);
  fireEvent.change(dt, { target: { value: isoLocal } });

  const sendBtn = getByRole("button", { name: /^send$/i });
  await act(async () => {
    fireEvent.click(sendBtn);
  });
  expect(onSend).toHaveBeenCalledTimes(1);
  const payload = onSend.mock.calls[0]?.[0] as SendPayload;
  expect(payload.sendMode.kind).toBe("scheduled");
  if (payload.sendMode.kind === "scheduled") {
    expect(typeof payload.sendMode.at).toBe("string");
    expect(payload.sendMode.at.length).toBeGreaterThan(8);
  }
});

test("ActiveDraftCard 'Send' disabled when scheduled time is in the past", () => {
  const draft = makeDraft();
  const { container, getByLabelText, getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  fireEvent.click(getByLabelText(/schedule/i));
  const dt = container.querySelector(
    'input[type="datetime-local"]',
  ) as HTMLInputElement;
  const past = new Date(Date.now() - 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16);
  fireEvent.change(dt, { target: { value: past } });
  const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
});

test("ActiveDraftCard 'Regenerate' calls onRegenerate", async () => {
  const onRegenerate = mock(async () => {});
  const draft = makeDraft();
  const { getByRole } = render(
    <ActiveDraftCard
      draft={draft}
      {...handlers}
      onRegenerate={onRegenerate}
    />,
  );
  const btn = getByRole("button", { name: /regenerate/i });
  await act(async () => {
    fireEvent.click(btn);
  });
  expect(onRegenerate).toHaveBeenCalledTimes(1);
});

test("ActiveDraftCard 'Save as Outlook draft' calls onSaveDraft with current fields", async () => {
  const onSaveDraft = mock(async (_p: SendPayload) => ({ ok: true }));
  const draft = makeDraft();
  const { container, getByRole } = render(
    <ActiveDraftCard
      draft={draft}
      {...handlers}
      onSaveDraft={onSaveDraft}
    />,
  );
  fireEvent.change(container.querySelector('input[name="subject"]')!, {
    target: { value: "Edited subject" },
  });
  const btn = getByRole("button", { name: /save as outlook draft/i });
  await act(async () => {
    fireEvent.click(btn);
  });
  expect(onSaveDraft).toHaveBeenCalledTimes(1);
  const payload = onSaveDraft.mock.calls[0]?.[0] as SendPayload;
  expect(payload.subject).toBe("Edited subject");
});

test("ActiveDraftCard surfaces error returned from onSend", async () => {
  const onSend = mock(async (_p: SendPayload) => ({
    ok: false,
    error: "outlook crashed",
  }));
  const draft = makeDraft();
  const { container, getByRole } = render(
    <ActiveDraftCard draft={draft} {...handlers} onSend={onSend} />,
  );
  await act(async () => {
    fireEvent.click(getByRole("button", { name: /^send$/i }));
  });
  expect(container.textContent).toContain("outlook crashed");
});

test("ActiveDraftCard form has accessible role and label", () => {
  const draft = makeDraft();
  const { container } = render(
    <ActiveDraftCard draft={draft} {...handlers} />,
  );
  const form = container.querySelector("form");
  expect(form).toBeTruthy();
  expect(form?.getAttribute("aria-label")).toBeTruthy();
});
