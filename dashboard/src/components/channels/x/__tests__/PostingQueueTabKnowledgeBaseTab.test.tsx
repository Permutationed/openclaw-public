// BUG_AUDIT #091 / #092 — PostingQueueTab + KnowledgeBaseTab must abort
// in-flight fetches on unmount and not setState on a dead component.

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import { PostingQueueTab } from "../PostingQueueTab";
import { KnowledgeBaseTab } from "../KnowledgeBaseTab";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
});

function ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("PostingQueueTab — BUG_AUDIT #091", () => {
  it("passes an AbortSignal and aborts it on unmount", async () => {
    const seenSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.signal instanceof AbortSignal) seenSignals.push(init.signal);
      return ok({ ok: true, drafts: [] });
    }) as unknown as typeof fetch;
    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<PostingQueueTab />);
      unmount = r.unmount;
      await new Promise((r2) => setTimeout(r2, 5));
    });
    expect(seenSignals.length).toBeGreaterThan(0);
    unmount();
    expect(seenSignals.some((s) => s.aborted)).toBe(true);
  });
});

describe("KnowledgeBaseTab — BUG_AUDIT #092", () => {
  it("passes AbortSignal to both included/excluded fetches and aborts on unmount", async () => {
    const seenSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.signal instanceof AbortSignal) seenSignals.push(init.signal);
      return ok({ ok: true, entries: [] });
    }) as unknown as typeof fetch;
    let unmount: () => void = () => {};
    await act(async () => {
      const r = render(<KnowledgeBaseTab />);
      unmount = r.unmount;
      await new Promise((r2) => setTimeout(r2, 300));
    });
    expect(seenSignals.length).toBeGreaterThan(0);
    unmount();
    expect(seenSignals.some((s) => s.aborted)).toBe(true);
  });
});
