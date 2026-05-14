// BUG_AUDIT #018 / #019 / #020
//
// #018 — CampaignBuilder rejects past scheduled times.
// #019 — ActiveDraftCard resets `mode` and `scheduledAt` when the draft
//        prop changes (e.g. Regenerate produced a new draft).
// #020 — ActiveDraftCard requires non-empty body.

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ActiveDraftCard, type SendPayload } from "../ActiveDraftCard";
import { CampaignBuilder } from "../CampaignBuilder";
import type { DraftResponse } from "@/lib/email/draft-maker";

afterEach(cleanup);

function makeDraft(overrides: Partial<DraftResponse> = {}): DraftResponse {
  return {
    to: "jane@acme.com",
    subject: "Re: hi",
    body: "hello there",
    fromAccount: "owner@astraea.example",
    citations: [],
    ...overrides,
  };
}

describe("ActiveDraftCard — BUG_AUDIT #019 / #020", () => {
  it("disables Send when body is empty (#020)", () => {
    const handlers = {
      onClear: () => {},
      onRegenerate: async () => {},
      onSend: vi.fn(async () => ({ ok: true })),
      onSaveDraft: vi.fn(async () => ({ ok: true })),
    };
    const draft = makeDraft({ body: "" });
    const { getByRole } = render(<ActiveDraftCard draft={draft} {...handlers} />);
    const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
  });

  it("disables Send when body is whitespace-only (#020)", () => {
    const handlers = {
      onClear: () => {},
      onRegenerate: async () => {},
      onSend: vi.fn(async () => ({ ok: true })),
      onSaveDraft: vi.fn(async () => ({ ok: true })),
    };
    const draft = makeDraft({ body: "   \n\t  " });
    const { getByRole } = render(<ActiveDraftCard draft={draft} {...handlers} />);
    const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
  });

  it("resets mode and scheduledAt when the draft changes (#019)", () => {
    const handlers = {
      onClear: () => {},
      onRegenerate: async () => {},
      onSend: vi.fn(async (_p: SendPayload) => ({ ok: true })),
      onSaveDraft: vi.fn(async () => ({ ok: true })),
    };
    const draftA = makeDraft({ to: "a@x.com" });
    const draftB = makeDraft({ to: "b@x.com" });
    const { container, getByLabelText, rerender, getByRole } = render(
      <ActiveDraftCard draft={draftA} {...handlers} />,
    );

    // Switch to schedule mode and set a future time on draft A.
    const scheduleRadio = getByLabelText(/schedule/i) as HTMLInputElement;
    fireEvent.click(scheduleRadio);
    const dt = container.querySelector(
      'input[type="datetime-local"]',
    ) as HTMLInputElement;
    expect(dt).toBeTruthy();
    const future = new Date(Date.now() + 60 * 60 * 1000)
      .toISOString()
      .slice(0, 16);
    fireEvent.change(dt, { target: { value: future } });

    // Now swap in draft B.
    rerender(<ActiveDraftCard draft={draftB} {...handlers} />);
    // The "now" radio should be selected; the datetime-local should not be
    // present because mode reset to "now".
    const nowRadio = getByLabelText(/send now/i) as HTMLInputElement;
    expect(nowRadio.checked).toBe(true);
    expect(container.querySelector('input[type="datetime-local"]')).toBeNull();

    // And Send is enabled (body is non-empty in draftB).
    const sendBtn = getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
  });
});

describe("CampaignBuilder — BUG_AUDIT #018", () => {
  it("disables submit when scheduled time is in the past", () => {
    const onSubmit = vi.fn(async () => ({ slug: "x" }));
    render(
      <CampaignBuilder
        onBack={() => {}}
        onSubmit={onSubmit}
      />,
    );
    // Fill the required text fields.
    const name = document.querySelector(
      'input[name="campaignName"]',
    ) as HTMLInputElement;
    const subject = document.querySelector(
      'input[name="templateSubject"]',
    ) as HTMLInputElement;
    const body = document.querySelector(
      'textarea[name="templateBody"]',
    ) as HTMLTextAreaElement;
    const csv = document.querySelector(
      'textarea[name="audienceCsv"]',
    ) as HTMLTextAreaElement;
    fireEvent.change(name, { target: { value: "Test campaign" } });
    fireEvent.change(subject, { target: { value: "Hi" } });
    fireEvent.change(body, { target: { value: "Body" } });
    fireEvent.change(csv, {
      target: { value: "name,email\nJane,jane@acme.com" },
    });

    // Pick scheduled mode + past time. We construct the datetime-local
    // string from local components so it's interpreted consistently with
    // the production code's `Date.parse(scheduledAt)` (which treats a
    // bare "YYYY-MM-DDTHH:MM" string as local time).
    const scheduledRadio = document.querySelector(
      'input[type="radio"][value="scheduled"]',
    ) as HTMLInputElement;
    fireEvent.click(scheduledRadio);
    const dt = document.querySelector(
      'input[name="scheduledAt"]',
    ) as HTMLInputElement;
    function toLocalDateTimeInput(d: Date): string {
      const pad = (n: number) => String(n).padStart(2, "0");
      return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
        `T${pad(d.getHours())}:${pad(d.getMinutes())}`
      );
    }
    const past = toLocalDateTimeInput(new Date(Date.now() - 24 * 60 * 60 * 1000));
    fireEvent.change(dt, { target: { value: past } });

    const submit = screen.getByRole("button", {
      name: /save campaign draft/i,
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // Future time enables it.
    const future = toLocalDateTimeInput(
      new Date(Date.now() + 24 * 60 * 60 * 1000),
    );
    fireEvent.change(dt, { target: { value: future } });
    const submit2 = screen.getByRole("button", {
      name: /save campaign draft/i,
    }) as HTMLButtonElement;
    expect(submit2.disabled).toBe(false);
  });
});
