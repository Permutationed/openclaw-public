import { test, expect, mock } from "bun:test";
import { render, fireEvent, act } from "@testing-library/react";
import { DraftMakerCard } from "./DraftMakerCard";
import type { DraftResponse } from "@/lib/email/draft-maker";

function noopDraft(): DraftResponse {
  return {
    to: "x@y.z",
    subject: "Hi",
    body: "body",
    fromAccount: "owner@astraea.example",
    citations: [],
  };
}

test("DraftMakerCard renders header, status pill, textarea, and button", () => {
  const onDraft = mock(async () => noopDraft());
  const { container, getByPlaceholderText, getByRole } = render(
    <DraftMakerCard onDraft={onDraft} />,
  );
  // Header text
  expect(container.textContent).toContain("DRAFT MAKER");
  // Default status label includes the live-services line
  expect(container.textContent).toContain("Hyper");
  expect(container.textContent).toContain("Outlook");
  expect(container.textContent).toContain("Calendar");
  // Textarea
  expect(getByPlaceholderText(/draft/i)).toBeTruthy();
  // Submit button
  const btn = getByRole("button", { name: /make draft/i });
  expect(btn).toBeTruthy();
});

test("DraftMakerCard accepts custom statusLabel", () => {
  const onDraft = mock(async () => noopDraft());
  const { container } = render(
    <DraftMakerCard onDraft={onDraft} statusLabel="Custom status" />,
  );
  expect(container.textContent).toContain("Custom status");
});

test("DraftMakerCard pre-fills textarea from initialPrompt", () => {
  const onDraft = mock(async () => noopDraft());
  const { container } = render(
    <DraftMakerCard onDraft={onDraft} initialPrompt="Pre-filled prompt" />,
  );
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea.value).toBe("Pre-filled prompt");
});

test("DraftMakerCard click 'Make draft' calls onDraft with the typed prompt", async () => {
  const onDraft = mock(async () => noopDraft());
  const { container, getByRole } = render(<DraftMakerCard onDraft={onDraft} />);
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Reply to my latest email" } });
  const btn = getByRole("button", { name: /make draft/i });
  await act(async () => {
    fireEvent.click(btn);
  });
  expect(onDraft).toHaveBeenCalledTimes(1);
  expect((onDraft.mock.calls as unknown[][])[0]?.[0]).toEqual({
    prompt: "Reply to my latest email",
  });
});

test("DraftMakerCard does not call onDraft when prompt is empty", async () => {
  const onDraft = mock(async () => noopDraft());
  const { getByRole } = render(<DraftMakerCard onDraft={onDraft} />);
  const btn = getByRole("button", { name: /make draft/i }) as HTMLButtonElement;
  // Disabled with no input
  expect(btn.disabled).toBe(true);
  await act(async () => {
    fireEvent.click(btn);
  });
  expect(onDraft).toHaveBeenCalledTimes(0);
});

test("DraftMakerCard shows loading state while onDraft is pending and disables the button", async () => {
  let resolveDraft: (r: DraftResponse) => void = () => {};
  const onDraft = mock(
    () => new Promise<DraftResponse>((resolve) => {
      resolveDraft = resolve;
    }),
  );
  const { container, getByRole } = render(<DraftMakerCard onDraft={onDraft} />);
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Test" } });
  const btn = getByRole("button", { name: /make draft/i }) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(btn);
  });
  // While pending, button is disabled and shows a loading indicator
  expect(btn.disabled).toBe(true);
  expect(container.textContent?.toLowerCase()).toContain("drafting");
  // Resolve to clean up
  await act(async () => {
    resolveDraft(noopDraft());
  });
});

test("DraftMakerCard shows error message when onDraft rejects", async () => {
  const onDraft = mock(async () => {
    throw new Error("bedrock blew up");
  });
  const { container, getByRole } = render(<DraftMakerCard onDraft={onDraft} />);
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Test" } });
  const btn = getByRole("button", { name: /make draft/i });
  await act(async () => {
    fireEvent.click(btn);
  });
  expect(container.textContent).toContain("bedrock blew up");
  // Button is re-enabled after error
  expect((btn as HTMLButtonElement).disabled).toBe(false);
});

test("DraftMakerCard renders three suggestion chips", () => {
  const onDraft = mock(async () => noopDraft());
  const { container } = render(<DraftMakerCard onDraft={onDraft} />);
  const chips = Array.from(
    container.querySelectorAll('[data-suggestion-chip="true"]'),
  );
  expect(chips.length).toBe(3);
  const text = chips.map((c) => c.textContent ?? "").join(" ");
  expect(text).toContain("investor");
  expect(text).toContain("call");
  expect(text).toContain("Decline");
});

test("DraftMakerCard clicking a suggestion fills textarea and auto-submits", async () => {
  const onDraft = mock(async () => noopDraft());
  const { container } = render(<DraftMakerCard onDraft={onDraft} />);
  const chips = Array.from(
    container.querySelectorAll('[data-suggestion-chip="true"]'),
  ) as HTMLButtonElement[];
  await act(async () => {
    fireEvent.click(chips[0]);
  });
  // Textarea got filled
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea.value.length).toBeGreaterThan(0);
  // And onDraft was auto-invoked
  expect(onDraft).toHaveBeenCalledTimes(1);
  expect((onDraft.mock.calls as unknown[][])[0]?.[0]).toEqual({ prompt: textarea.value });
});

test("DraftMakerCard form has accessible label", () => {
  const onDraft = mock(async () => noopDraft());
  const { container } = render(<DraftMakerCard onDraft={onDraft} />);
  const form = container.querySelector("form");
  expect(form).toBeTruthy();
  expect(form?.getAttribute("aria-label")).toBeTruthy();
});
