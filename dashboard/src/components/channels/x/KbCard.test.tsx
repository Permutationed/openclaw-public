import { test, expect, mock, beforeEach, afterEach } from "bun:test";
import { render, fireEvent } from "@testing-library/react";
import { KbCard } from "./KbCard";
import type { KbEntry } from "@/lib/x-likes/types";

const includedEntry: KbEntry = {
  id: "kb_inc_1",
  tweetId: "1111",
  text: "this is an included tweet about brutalism",
  authorHandle: "alice",
  source: "like",
  status: "included",
  addedAt: "2026-05-04T12:00:00.000Z",
};

const excludedEntry: KbEntry = {
  id: "kb_exc_1",
  tweetId: "2222",
  text: "this is an excluded tweet",
  authorHandle: "bob",
  source: "manual",
  status: "excluded",
  addedAt: "2026-05-04T12:00:00.000Z",
  excludedAt: "2026-05-04T13:00:00.000Z",
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("KbCard renders authorHandle and text", () => {
  const { container } = render(
    <KbCard entry={includedEntry} onChanged={() => {}} />,
  );
  expect(container.textContent).toContain("alice");
  expect(container.textContent).toContain("this is an included tweet about brutalism");
});

test("KbCard shows manual pill only when source is manual", () => {
  const { container: included } = render(
    <KbCard entry={includedEntry} onChanged={() => {}} />,
  );
  expect(included.textContent?.toLowerCase()).not.toContain("manual");

  const { container: excluded } = render(
    <KbCard entry={excludedEntry} onChanged={() => {}} />,
  );
  expect(excluded.textContent?.toLowerCase()).toContain("manual");
});

test("KbCard applies opacity-50 when entry is excluded", () => {
  const { container: inc } = render(
    <KbCard entry={includedEntry} onChanged={() => {}} />,
  );
  const incRoot = inc.firstElementChild as HTMLElement;
  expect(incRoot.className).not.toContain("opacity-50");

  const { container: exc } = render(
    <KbCard entry={excludedEntry} onChanged={() => {}} />,
  );
  const excRoot = exc.firstElementChild as HTMLElement;
  expect(excRoot.className).toContain("opacity-50");
});

test("KbCard shows warn pill on excluded cards", () => {
  const { container } = render(
    <KbCard entry={excludedEntry} onChanged={() => {}} />,
  );
  const pills = Array.from(container.querySelectorAll("span")).filter((s) =>
    s.className.includes("border-2"),
  );
  const warn = pills.find((p) => p.className.includes("bg-warn"));
  expect(warn).toBeTruthy();
});

test("KbCard click on status pill posts exclude when included", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <KbCard entry={includedEntry} onChanged={() => {}} />,
  );
  const toggle = container.querySelector(
    '[data-testid="kb-status-toggle"]',
  ) as HTMLButtonElement;
  expect(toggle).toBeTruthy();
  fireEvent.click(toggle);
  await Promise.resolve();
  await Promise.resolve();

  expect(fetchMock).toHaveBeenCalled();
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/x-likes/kb");
  expect(init?.method).toBe("POST");
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "exclude", id: "kb_inc_1" });
});

test("KbCard click on status pill posts reinclude when excluded", async () => {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
  const { container } = render(
    <KbCard entry={excludedEntry} onChanged={() => {}} />,
  );
  const toggle = container.querySelector(
    '[data-testid="kb-status-toggle"]',
  ) as HTMLButtonElement;
  fireEvent.click(toggle);
  await Promise.resolve();
  await Promise.resolve();

  expect(fetchMock).toHaveBeenCalled();
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/x-likes/kb");
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual({ action: "reinclude", id: "kb_exc_1" });
});

test("KbCard calls onChanged after successful action", async () => {
  const onChanged = mock(() => {});
  const { container } = render(
    <KbCard entry={includedEntry} onChanged={onChanged} />,
  );
  const toggle = container.querySelector(
    '[data-testid="kb-status-toggle"]',
  ) as HTMLButtonElement;
  fireEvent.click(toggle);
  // wait for awaited fetch + json + onChanged
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  expect(onChanged).toHaveBeenCalled();
});
