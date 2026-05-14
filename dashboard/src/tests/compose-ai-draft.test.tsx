import { test, expect, mock, afterEach } from "bun:test";
import { render, act } from "@testing-library/react";
import { ComposeStrip } from "../components/email/ComposeStrip";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

test("Draft with AI button hits the draft endpoint, fills body, focuses textarea", async () => {
  const fetchMock = mock(async () =>
    new Response(
      JSON.stringify({
        body: "Tuesday at 2pm works.",
        modelId: "us.anthropic.claude-sonnet-4-6",
        costUsd: 0.001,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const { container } = render(
    <ComposeStrip
      enableAiDraft
      threadContext={{ id: "t1", text: "Hi Josh, want to chat?" }}
    />,
  );
  const button = container.querySelector(
    "[data-testid='ai-draft-button']",
  ) as HTMLButtonElement | null;
  expect(button).not.toBeNull();

  await act(async () => {
    button!.click();
    await flush();
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const ta = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(ta.value).toBe("Tuesday at 2pm works.");
  expect(document.activeElement).toBe(ta);

  const args = fetchMock.mock.calls[0] as unknown[];
  expect(args[0]).toBe("/api/channels/email/draft");
  const init = args[1] as { body?: string };
  const sent = JSON.parse(init.body ?? "{}");
  expect(sent.threadId).toBe("t1");
  expect(sent.threadText).toContain("Hi Josh");
});

test("daily-cap-exceeded surfaces an error, leaves textarea unchanged", async () => {
  const fetchMock = mock(async () =>
    new Response(
      JSON.stringify({ error: "daily AI draft cap reached" }),
      { status: 429, headers: { "content-type": "application/json" } },
    ),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const { container } = render(
    <ComposeStrip
      enableAiDraft
      threadContext={{ id: "t2", text: "ping" }}
    />,
  );
  const button = container.querySelector(
    "[data-testid='ai-draft-button']",
  ) as HTMLButtonElement;
  await act(async () => {
    button.click();
    await flush();
  });

  const err = container.querySelector("[data-testid='ai-draft-error']");
  expect(err).not.toBeNull();
  expect(err!.textContent).toContain("Draft failed");
  const ta = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(ta.value).toBe("");
});

test("Draft with AI hidden when enableAiDraft=false or no threadContext", () => {
  const { container } = render(<ComposeStrip />);
  expect(
    container.querySelector("[data-testid='ai-draft-button']"),
  ).toBeNull();
});
