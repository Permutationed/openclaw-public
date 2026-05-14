import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MentionEvent } from "../mention-scraper";
import type { GenerateInput, GenerateResult } from "../generate";
import type { KbEntry } from "@/lib/x-likes/types";

let tmpRoot: string;

mock.module("@/lib/env", () => ({
  env: new Proxy(
    {},
    {
      get(_, prop: string) {
        if (prop === "HOME") return tmpRoot;
        if (prop === "LAMBDA_BASE_URL") return "";
        if (prop === "LAMBDA_MODEL") return "Qwen/Qwen2.5-72B-Instruct-AWQ";
        return undefined;
      },
    },
  ),
  getOpenclawToken: () => "",
  getLambdaApiKey: () => "",
}));

import { runRepliesFlow, MENTIONS_CURSOR_FILE } from "../replies-flow";
import { addMutedKeyword, readAll } from "../replies";

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "x-replies-flow-"));
  mkdirSync(join(tmpRoot, ".openclaw", "dashboard", "x"), { recursive: true });
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function mention(overrides: Partial<MentionEvent> = {}): MentionEvent {
  return {
    id: "mention-1",
    tweetId: "1000",
    authorHandle: "alice",
    authorName: "Alice",
    text: "@you what do you think of agents?",
    url: "https://x.com/alice/status/1000",
    capturedAt: "2026-05-04T10:00:00Z",
    ...overrides,
  };
}

function fakeGenerate(text: string, usedKbIds: string[] = []): typeof import("../generate").generateX {
  return (async (_: GenerateInput): Promise<GenerateResult> => ({
    text,
    validation: { valid: true, issues: [] },
    modelUsed: "test-model",
    examplesUsed: 3,
    confidence: 3 / 7,
    usedKbIds,
  })) as typeof import("../generate").generateX;
}

function fakeKb(entries: KbEntry[] = []): () => Promise<KbEntry[]> {
  return async () => entries;
}

describe("runRepliesFlow", () => {
  test("scrapes mentions, generates a suggestion per non-muted mention, appends to store", async () => {
    const mentions: MentionEvent[] = [
      mention({ tweetId: "1000", authorHandle: "alice", text: "thoughts on agents?" }),
      mention({ tweetId: "1001", authorHandle: "bob", id: "mention-2", text: "ship it" }),
    ];
    const calls: GenerateInput[] = [];
    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate: ((input: GenerateInput) => {
        calls.push(input);
        return fakeGenerate("nice reply", ["kb-1"])(input);
      }) as typeof import("../generate").generateX,
      loadKb: fakeKb([
        {
          id: "kb-1",
          tweetId: "x",
          text: "context",
          authorHandle: "z",
          source: "like",
          status: "included",
          addedAt: "2026-05-01T00:00:00Z",
        },
      ]),
    });
    expect(r.ok).toBe(true);
    expect(r.data?.mentionsScanned).toBe(2);
    expect(r.data?.suggestionsAppended).toBe(2);
    expect(r.data?.muted).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0].kind).toBe("reply");
    expect(calls[0].context).toBe("thoughts on agents?");
    expect(calls[0].contextAuthor).toBe("alice");
    expect(calls[0].kbCorpus).toHaveLength(1);

    const suggestions = await readAll();
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0].suggestedReply).toBe("nice reply");
    expect(suggestions[0].usedKbIds).toEqual(["kb-1"]);
    expect(suggestions[0].confidence).toBeCloseTo(3 / 7, 5);
    expect(suggestions[0].status).toBe("pending");
  });

  test("skips muted mentions (case-insensitive substring) and counts them", async () => {
    await addMutedKeyword("crypto");
    const mentions: MentionEvent[] = [
      mention({ tweetId: "1", text: "buy CRYPTO now!!!" }),
      mention({ tweetId: "2", id: "m2", text: "thoughts on agents?" }),
    ];
    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(r.ok).toBe(true);
    expect(r.data?.mentionsScanned).toBe(2);
    expect(r.data?.suggestionsAppended).toBe(1);
    expect(r.data?.muted).toBe(1);
    const suggestions = await readAll();
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].mentionTweetId).toBe("2");
  });

  test("advances the cursor to the newest mention's tweetId after a successful run", async () => {
    expect(existsSync(MENTIONS_CURSOR_FILE())).toBe(false);
    const mentions: MentionEvent[] = [
      // Scraper returns chronologically-newest-first.
      mention({ tweetId: "999", id: "m-newest" }),
      mention({ tweetId: "998", id: "m-mid" }),
      mention({ tweetId: "997", id: "m-old" }),
    ];
    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(r.data?.cursorAdvanced).toBe(true);
    const cursor = JSON.parse(readFileSync(MENTIONS_CURSOR_FILE(), "utf8"));
    expect(cursor.lastTweetId).toBe("999");
  });

  test("does NOT advance the cursor when no mentions were scraped", async () => {
    const seedCursor = { lastTweetId: "555" };
    mkdirSync(join(tmpRoot, ".openclaw", "dashboard", "x"), { recursive: true });
    writeFileSync(MENTIONS_CURSOR_FILE(), JSON.stringify(seedCursor), "utf8");

    const r = await runRepliesFlow({
      scrape: async () => [],
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(r.ok).toBe(true);
    expect(r.data?.mentionsScanned).toBe(0);
    expect(r.data?.cursorAdvanced).toBe(false);
    const cursor = JSON.parse(readFileSync(MENTIONS_CURSOR_FILE(), "utf8"));
    expect(cursor.lastTweetId).toBe("555");
  });

  test("passes the cursor's lastTweetId to scrapeMentions as sinceTweetId", async () => {
    writeFileSync(
      MENTIONS_CURSOR_FILE(),
      JSON.stringify({ lastTweetId: "777" }),
      "utf8",
    );
    let receivedOpts: { sinceTweetId?: string } | undefined;
    await runRepliesFlow({
      scrape: async (opts) => {
        receivedOpts = opts;
        return [];
      },
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(receivedOpts?.sinceTweetId).toBe("777");
  });

  test("a single failing generateX does not abort the whole batch but surfaces errors [C-5]", async () => {
    const mentions: MentionEvent[] = [
      mention({ tweetId: "1", id: "m1", text: "boom" }),
      mention({ tweetId: "2", id: "m2", text: "ok" }),
    ];
    const generate = (async (input: GenerateInput): Promise<GenerateResult> => {
      if (input.context === "boom") throw new Error("rate limited");
      return {
        text: "fine",
        validation: { valid: true, issues: [] },
        modelUsed: "test",
        examplesUsed: 1,
        confidence: 1 / 7,
        usedKbIds: [],
      };
    }) as typeof import("../generate").generateX;
    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate,
      loadKb: fakeKb([]),
    });
    // Per-mention errors are surfaced (ok=false, errors>0) so the
    // failure isn't silently dropped, but the batch still processes
    // the other mentions [C-5].
    expect(r.ok).toBe(false);
    expect(r.data?.errors).toBe(1);
    expect(r.data?.mentionsScanned).toBe(2);
    expect(r.data?.suggestionsAppended).toBe(1);
    // Cursor must NOT advance past an errored mention or it gets
    // skipped forever on the next sweep.
    expect(r.data?.cursorAdvanced).toBe(false);
    const suggestions = await readAll();
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].suggestedReply).toBe("fine");
  });

  test("returns ok:false when scrapeMentions throws", async () => {
    const r = await runRepliesFlow({
      scrape: async () => {
        throw new Error("logged out");
      },
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("logged out");
  });

  test("muted match is case-insensitive and substring-based", async () => {
    await addMutedKeyword("Spam");
    const mentions: MentionEvent[] = [
      mention({ tweetId: "1", text: "huge SPAMMER alert" }),
      mention({ tweetId: "2", id: "m2", text: "all good" }),
    ];
    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate: fakeGenerate("ok"),
      loadKb: fakeKb([]),
    });
    expect(r.data?.muted).toBe(1);
    expect(r.data?.suggestionsAppended).toBe(1);
  });

  test("[C-7] does NOT re-append a suggestion for a tweetId that already has a non-error suggestion", async () => {
    // First sweep generates a suggestion for tweetId=42.
    const initial: MentionEvent[] = [
      mention({ tweetId: "42", id: "m42", text: "first" }),
    ];
    const r1 = await runRepliesFlow({
      scrape: async () => initial,
      generate: fakeGenerate("first reply"),
      loadKb: fakeKb([]),
    });
    expect(r1.data?.suggestionsAppended).toBe(1);

    // Second sweep returns the SAME tweet alongside a fresh one. The
    // pre-fix flow blindly called appendSuggestion for both, leaving
    // two pending rows for tweetId=42 and letting the operator approve
    // each separately (double-post). With the dedupe, the fresh
    // mention is generated and the duplicate is skipped.
    const second: MentionEvent[] = [
      mention({ tweetId: "43", id: "m43", text: "fresh" }),
      mention({ tweetId: "42", id: "m42-dup", text: "first" }),
    ];
    const r2 = await runRepliesFlow({
      scrape: async () => second,
      generate: fakeGenerate("second reply"),
      loadKb: fakeKb([]),
    });
    expect(r2.data?.suggestionsAppended).toBe(1);
    expect(r2.data?.duplicates).toBe(1);

    const suggestions = await readAll();
    const for42 = suggestions.filter((s) => s.mentionTweetId === "42");
    expect(for42).toHaveLength(1);
    expect(for42[0].suggestedReply).toBe("first reply");
  });

  test("[C-7] dedupe still allows regenerating after a previous suggestion errored out", async () => {
    // First sweep creates a suggestion for tweetId=99.
    await runRepliesFlow({
      scrape: async () => [mention({ tweetId: "99", id: "m99", text: "ping" })],
      generate: fakeGenerate("first"),
      loadKb: fakeKb([]),
    });
    // Mark it as "error" (e.g. a downstream send failure marked it bad).
    const all = await readAll();
    expect(all).toHaveLength(1);
    const { setSuggestionStatus } = await import("../replies");
    await setSuggestionStatus(all[0].id, "error", "send failed");

    // Re-running should now allow a fresh suggestion for tweetId=99 —
    // we only dedupe against non-error rows.
    const r = await runRepliesFlow({
      scrape: async () => [mention({ tweetId: "99", id: "m99", text: "ping" })],
      generate: fakeGenerate("second"),
      loadKb: fakeKb([]),
    });
    expect(r.data?.suggestionsAppended).toBe(1);
    expect(r.data?.duplicates).toBe(0);
  });

  test("[C-6] outcomes-array drives cursor advancement (any error pins cursor)", async () => {
    // Three mentions newest-first; middle one errors.
    const mentions: MentionEvent[] = [
      mention({ tweetId: "300", id: "newest", text: "ok-new" }),
      mention({ tweetId: "200", id: "middle", text: "boom" }),
      mention({ tweetId: "100", id: "oldest", text: "ok-old" }),
    ];
    const generate = (async (input: GenerateInput): Promise<GenerateResult> => {
      if (input.context === "boom") throw new Error("rate limited");
      return {
        text: "fine",
        validation: { valid: true, issues: [] },
        modelUsed: "test",
        examplesUsed: 1,
        confidence: 1 / 7,
        usedKbIds: [],
      };
    }) as typeof import("../generate").generateX;

    const r = await runRepliesFlow({
      scrape: async () => mentions,
      generate,
      loadKb: fakeKb([]),
    });
    // Any error must pin the cursor in place so the errored mention
    // can be retried on the next sweep (C-7 dedupe protects the
    // already-successful older + newer mentions from being re-appended).
    expect(r.data?.errors).toBe(1);
    expect(r.data?.cursorAdvanced).toBe(false);
  });
});
