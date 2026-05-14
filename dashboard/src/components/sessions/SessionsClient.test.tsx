import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { SessionsClient, type SessionsClientProps } from "./SessionsClient";

interface MockState {
  rawResolvers: Array<{ id: string; resolve: (data: unknown) => void }>;
}

function makeFetchMock(state: MockState): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("/api/sessions?id=")) {
      const id = decodeURIComponent(url.split("id=")[1] ?? "");
      let resolveFn!: (data: unknown) => void;
      const gate = new Promise<unknown>((res) => (resolveFn = res));
      state.rawResolvers.push({ id, resolve: resolveFn });
      const data = await gate;
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let state: MockState;

beforeEach(() => {
  state = { rawResolvers: [] };
  globalThis.fetch = makeFetchMock(state);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const sessions: SessionsClientProps["sessions"] = [
  { id: "sess-A", channel: "x", shortId: "A", time: "9:00", subject: "Session A", meta: "" },
  { id: "sess-B", channel: "x", shortId: "B", time: "10:00", subject: "Session B", meta: "" },
];

const detailMeta: SessionsClientProps["detailMeta"] = {
  "sess-A": { title: "Session A", meta: { id: "sess-A" } },
  "sess-B": { title: "Session B", meta: { id: "sess-B" } },
};

test("M14: SessionsClient — stale viewRaw response from session A is suppressed once user selects session B", async () => {
  const { container } = render(
    <SessionsClient
      sessions={sessions}
      detailMeta={detailMeta}
      initialSessionId="sess-A"
    />,
  );

  // Wait for the transcript-load fetch on sess-A to register so the
  // selectedId effect's fetch is identifiable in the resolvers list.
  await waitFor(() => {
    expect(state.rawResolvers.some((r) => r.id === "sess-A")).toBe(true);
  });

  // Find and click "View raw JSON" button. SessionDetail renders this
  // button; locate by text content.
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const viewRaw = buttons.find((b) => /raw|view raw/i.test(b.textContent ?? ""))!;
  expect(viewRaw).toBeTruthy();
  await act(async () => {
    fireEvent.click(viewRaw);
  });
  // Now there's a viewRaw fetch for sess-A pending; the transcript-load
  // fetch is also for sess-A.
  await waitFor(() => {
    const aCalls = state.rawResolvers.filter((r) => r.id === "sess-A");
    expect(aCalls.length).toBeGreaterThanOrEqual(2);
  });
  const viewRawAResolver = state.rawResolvers.filter((r) => r.id === "sess-A").at(-1)!;

  // Switch to sess-B BEFORE the raw-A response lands.
  const sessionRows = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const bRow = sessionRows.find((b) => /Session B/.test(b.textContent ?? ""))!;
  expect(bRow).toBeTruthy();
  await act(async () => {
    fireEvent.click(bRow);
  });

  // Now resolve the in-flight viewRaw for sess-A. The M14 guard should
  // discard the response (selectedId is now sess-B).
  await act(async () => {
    viewRawAResolver.resolve({ id: "sess-A", events: [{ text: "secret-A-content" }] });
    await new Promise((r) => setTimeout(r, 30));
  });

  // The raw-JSON modal should NOT be open with stale A content.
  // The raw modal opens when rawJson state is non-null; verify by
  // looking for the modal structure or the leaked content.
  expect(container.textContent ?? "").not.toContain("secret-A-content");
});
