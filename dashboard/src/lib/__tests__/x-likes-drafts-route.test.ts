import {
  describe,
  expect,
  test,
  mock,
  beforeEach,
  afterEach,
  afterAll,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Draft } from "@/lib/x-likes/types";

// ---------------------------------------------------------------------------
// Source-level smoke tests. Kept as a quick guard against accidental literal
// removals; behavioral tests below are the real coverage.
// ---------------------------------------------------------------------------

describe("api/x-likes/drafts approval safety (source smoke)", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/x-likes/drafts/route.ts"),
    "utf8",
  );

  test("default approval still routes through the X gate in draft-only mode", () => {
    expect(SRC).toMatch(/"draft_only"/);
  });

  test("priority:'now' approval routes through auto_post (bypasses pacer)", () => {
    expect(SRC).toMatch(/"auto_post"/);
    expect(SRC).toMatch(/priority\s*===\s*"now"/);
  });

  test("draft-only approval is considered successful without requiring a send", () => {
    expect(SRC).toMatch(/outcome\.outcome\s*===\s*"draft_kept"/);
  });
});

// ---------------------------------------------------------------------------
// Behavioral tests. Mock the X gate + store + filters so we can assert the
// route hands `forceMode` to enqueueAndRoute correctly per priority arm.
// Closes the soundness gap where regex-on-source can't distinguish a buggy
// `priority === "now" ? "auto_post" : "auto_post"` from a correct ternary.
// ---------------------------------------------------------------------------

interface EnqueueArgs {
  body: string;
  kind: "post" | "reply";
  forceMode: "draft_only" | "auto_post";
}

let enqueueImpl: (args: EnqueueArgs) => Promise<unknown>;
const enqueueMock = mock((args: EnqueueArgs) => enqueueImpl(args));

// Defensive completeness (Option A): bun's `mock.module` is process-wide, so
// every value export of `@/lib/x/gate` must be declared here — otherwise
// downstream test files that import from gate get `undefined` for the
// missing names and crash with `Export named 'X' not found`.
mock.module("@/lib/x/gate", () => ({
  enqueueAndRoute: enqueueMock,
  startOfTodayUtcIso: () => "2026-05-04T00:00:00.000Z",
  extractReplyTarget: (_url: string) => ({ handle: null, canonical: false }),
  gatedSendExistingItem: async () => ({ ok: false, error: "stub" }),
}));

const PENDING_DRAFT: Draft = {
  id: "draft_test_1",
  text: "this is a perfectly fine pending draft about brutalism in design",
  status: "pending",
  createdAt: "2026-05-04T12:00:00.000Z",
};

let draftsState: Draft[] = [PENDING_DRAFT];

// Defensive completeness (Option A): every value export of
// `@/lib/x-likes/store` must be declared here. Path-getter constants
// (LIKES_FILE, etc.) use `/tmp/...` placeholders since they are pure
// path resolvers; downstream code that hits them in this file should
// not be touching real disk anyway.
mock.module("@/lib/x-likes/store", () => ({
  LIKES_FILE: () => "/tmp/openclaw-test-likes.jsonl",
  KB_FILE: () => "/tmp/openclaw-test-kb.jsonl",
  DRAFTS_FILE: () => "/tmp/openclaw-test-drafts.jsonl",
  SETTINGS_FILE: () => "/tmp/openclaw-test-settings.json",
  GENERATION_LOCK_KEY: "x-likes:generation",
  SettingsCorruptError: class extends Error {
    constructor(message = "corrupt") {
      super(message);
      this.name = "SettingsCorruptError";
    }
  },
  readLikes: async () => [],
  findNewestLikeId: async () => undefined,
  appendNewLikes: async (_candidates: unknown[]) => [],
  readKb: async () => [],
  readIncludedKb: async () => [],
  addKbEntry: async (_entry: unknown) => null,
  addKbEntries: async (_entries: unknown[]) => [],
  setKbStatus: async (_id: string, _status: unknown) => null,
  readDrafts: async () => draftsState.map((d) => ({ ...d })),
  readPendingDrafts: async () =>
    draftsState.filter((d) => d.status === "pending").map((d) => ({ ...d })),
  appendDraft: async (_draft: Draft) => {},
  readSettings: async () => ({
    enabled: true,
    updatedAt: "2026-05-04T00:00:00.000Z",
  }),
  readSettingsOrDefault: async () => ({
    enabled: true,
    updatedAt: "2026-05-04T00:00:00.000Z",
  }),
  writeSettings: async (_patch: unknown) => ({
    enabled: true,
    updatedAt: "2026-05-04T00:00:00.000Z",
  }),
  newId: () => `id_${Math.random().toString(36).slice(2)}`,
  transitionDraft: async (
    id: string,
    _expectedFrom: unknown,
    patch: (d: Draft) => Draft,
  ) => {
    const idx = draftsState.findIndex((d) => d.id === id);
    if (idx < 0) return { ok: false, reason: "not_found" };
    const updated = patch(draftsState[idx]);
    draftsState[idx] = updated;
    return { ok: true, draft: updated };
  },
  updateDraft: async (id: string, patch: (d: Draft) => Draft) => {
    const idx = draftsState.findIndex((d) => d.id === id);
    if (idx < 0) return null;
    const updated = patch(draftsState[idx]);
    draftsState[idx] = updated;
    return updated;
  },
}));

// Defensive completeness (Option A): both `filterOne` AND `filterDrafts`
// must be declared, otherwise other test files importing `filterDrafts`
// crash with `Export named 'filterDrafts' not found`.
mock.module("@/lib/x-likes/filters", () => ({
  filterOne: (input: string) => ({ ok: true, text: input }),
  filterDrafts: (drafts: Array<{ text: string }>) => ({
    kept: drafts,
    dropped: [],
    report: { total: drafts.length, kept: drafts.length, dropped: 0 },
  }),
}));

mock.module("@/lib/route-auth", () => ({
  requireRouteAuth: () => ({ ok: true }),
  withRouteAuth: <TCtx>(handler: (req: Request, ctx: TCtx) => Promise<Response>) =>
    async (req: Request, ctx: TCtx) => handler(req, ctx),
}));

function makeReq(body: unknown): Request {
  return new Request("http://127.0.0.1:3000/api/x-likes/drafts", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:3000",
    },
    body: JSON.stringify(body),
  });
}

describe("api/x-likes/drafts approval (behavioral)", () => {
  beforeEach(() => {
    enqueueMock.mockClear();
    draftsState = [{ ...PENDING_DRAFT }];
    enqueueImpl = async (args) => ({
      outcome: args.forceMode === "auto_post" ? "auto_sent" : "draft_kept",
      item: {
        id: "queue_item_1",
        recipient: "@self",
        body: args.body,
        vendor: "browser",
        kind: args.kind,
        status: args.forceMode === "auto_post" ? "sent" : "queued",
        createdAt: "2026-05-04T12:00:01.000Z",
        sentAt: args.forceMode === "auto_post" ? "2026-05-04T12:00:02.000Z" : undefined,
      },
    });
  });

  afterEach(() => {
    enqueueMock.mockClear();
  });

  // Cross-file isolation (Option B): bun's `mock.module()` is process-wide
  // and persists across test files. `mock.restore()` does NOT undo
  // `mock.module()` (per bun docs:
  // node_modules/bun-types/docs/test/mocks.mdx — "Doing so does not reset
  // the value of modules overridden with `mock.module()`."). We must
  // re-mock with the real exports, using a query-string cache-bypass to
  // import the real modules while they are still mocked. This relies on
  // Option A above declaring every export name so the re-mock can
  // override every key already in the module's frozen export shape.
  afterAll(async () => {
    const cb = `?bypass=${Math.random()}`;
    const realGate = await import(`@/lib/x/gate${cb}`);
    const realStore = await import(`@/lib/x-likes/store${cb}`);
    const realFilters = await import(`@/lib/x-likes/filters${cb}`);
    const realAuth = await import(`@/lib/route-auth${cb}`);
    mock.module(
      "@/lib/x/gate",
      () =>
        Object.fromEntries(
          Object.keys(realGate).map((k) => [
            k,
            (realGate as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.module(
      "@/lib/x-likes/store",
      () =>
        Object.fromEntries(
          Object.keys(realStore).map((k) => [
            k,
            (realStore as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.module(
      "@/lib/x-likes/filters",
      () =>
        Object.fromEntries(
          Object.keys(realFilters).map((k) => [
            k,
            (realFilters as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.module(
      "@/lib/route-auth",
      () =>
        Object.fromEntries(
          Object.keys(realAuth).map((k) => [
            k,
            (realAuth as Record<string, unknown>)[k],
          ]),
        ),
    );
    mock.restore();
  });

  test("priority:'now' calls enqueueAndRoute with forceMode='auto_post'", async () => {
    const { POST } = await import("@/app/api/x-likes/drafts/route");
    const res = await POST(
      makeReq({ action: "approve", id: PENDING_DRAFT.id, priority: "now" }),
    );
    expect(res.status).toBe(200);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const call = enqueueMock.mock.calls[0]?.[0] as EnqueueArgs;
    expect(call.forceMode).toBe("auto_post");
    expect(call.kind).toBe("post");
    expect(call.body).toBe(PENDING_DRAFT.text);
  });

  test("default (no priority) calls enqueueAndRoute with forceMode='draft_only'", async () => {
    const { POST } = await import("@/app/api/x-likes/drafts/route");
    const res = await POST(
      makeReq({ action: "approve", id: PENDING_DRAFT.id }),
    );
    expect(res.status).toBe(200);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const call = enqueueMock.mock.calls[0]?.[0] as EnqueueArgs;
    expect(call.forceMode).toBe("draft_only");
    expect(call.kind).toBe("post");
    expect(call.body).toBe(PENDING_DRAFT.text);
  });

  test("priority:'other-string' (not 'now') falls back to draft_only", async () => {
    const { POST } = await import("@/app/api/x-likes/drafts/route");
    const res = await POST(
      makeReq({
        action: "approve",
        id: PENDING_DRAFT.id,
        priority: "later",
      }),
    );
    expect(res.status).toBe(200);
    const call = enqueueMock.mock.calls[0]?.[0] as EnqueueArgs;
    expect(call.forceMode).toBe("draft_only");
  });
});
