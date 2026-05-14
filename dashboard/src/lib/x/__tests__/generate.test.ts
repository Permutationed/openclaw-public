import { describe, test, expect, beforeEach, mock } from "bun:test";
import type { KbEntry } from "@/lib/x-likes/types";

let lastSystemPrompt = "";
let mockReplyText = "ok";

mock.module("@/lib/llm/qwen-chat", () => ({
  qwenInvoke: async (req: { system?: string; prompt: string; modelId?: string }) => {
    lastSystemPrompt = req.system ?? "";
    return {
      text: mockReplyText,
      modelId: req.modelId ?? "Qwen/Qwen2.5-72B-Instruct-AWQ",
      inputTokens: 10,
      outputTokens: 5,
    };
  },
}));

import { generateX, selectKbEntries } from "../generate";

function kb(id: string, text: string, overrides: Partial<KbEntry> = {}): KbEntry {
  return {
    id,
    tweetId: id,
    text,
    authorHandle: "alice",
    source: "like",
    status: "included",
    addedAt: "2026-05-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  lastSystemPrompt = "";
  mockReplyText = "ok";
});

describe("generateX — KB corpus + confidence", () => {
  test("returns empty usedKbIds and confidence=0 when no kbCorpus and no voice", async () => {
    const r = await generateX({
      kind: "post",
      context: "shipping ai agents",
      voiceOverride: [],
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(r.usedKbIds).toEqual([]);
    expect(r.confidence).toBe(0);
    expect(r.examplesUsed).toBe(0);
  });

  test("confidence is min(1, examplesUsed / 7), KB does not affect it", async () => {
    const voice = Array.from({ length: 3 }, (_, i) => ({
      filename: `v${i}.md`,
      body: `voice example ${i} about agents`,
    }));
    const corpus = Array.from({ length: 5 }, (_, i) =>
      kb(`kb-${i}`, `kb tweet ${i} about agents`),
    );
    const r = await generateX({
      kind: "post",
      context: "agents",
      voiceOverride: voice,
      kbCorpus: corpus,
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(r.examplesUsed).toBe(3);
    expect(r.confidence).toBeCloseTo(3 / 7, 5);
  });

  test("confidence caps at 1 when many voice examples", async () => {
    const voice = Array.from({ length: 12 }, (_, i) => ({
      filename: `v${i}.md`,
      body: `example ${i} about ai shipping`,
    }));
    const r = await generateX({
      kind: "post",
      context: "ai shipping",
      voiceOverride: voice,
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(r.confidence).toBe(1);
  });

  test("usedKbIds reports up to 7 ranked KB ids when kbCorpus is supplied", async () => {
    const corpus = [
      kb("a", "deploy agents to production every day"),
      kb("b", "sourdough recipe tips"),
      kb("c", "agent retries production deploy logs"),
      kb("d", "weekend hike trail"),
      kb("e", "agents agents agents production"),
      kb("f", "kubernetes cluster scaling"),
      kb("g", "tea brewing temperature"),
      kb("h", "agent prompt engineering"),
      kb("i", "agent tool use evaluation"),
    ];
    const r = await generateX({
      kind: "reply",
      context: "what's the best way to debug agent production failures?",
      contextAuthor: "alice",
      voiceOverride: [],
      kbCorpus: corpus,
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(r.usedKbIds.length).toBeLessThanOrEqual(7);
    // The agent/production-heavy entries must rank at the very top.
    const top3 = r.usedKbIds.slice(0, 3);
    for (const id of ["c", "e"]) {
      expect(top3).toContain(id);
    }
  });

  test("system prompt embeds <kb-corpus> block when kbCorpus is provided", async () => {
    const corpus = [kb("kb-1", "production agents need retries")];
    await generateX({
      kind: "reply",
      context: "agents production",
      voiceOverride: [],
      kbCorpus: corpus,
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(lastSystemPrompt).toContain("<kb-corpus>");
    expect(lastSystemPrompt).toContain("production agents need retries");
    expect(lastSystemPrompt).toContain('id="kb-1"');
  });

  test("system prompt has no <kb-corpus> block when kbCorpus is omitted", async () => {
    await generateX({
      kind: "post",
      context: "ai",
      voiceOverride: [],
      rulesOverride: {
        max_length: 280,
        banned_phrases: [],
        required_disclaimers: [],
        max_posts_per_day: 99,
        max_replies_per_target_per_day: 99,
      },
    });
    expect(lastSystemPrompt).not.toContain("<kb-corpus>");
  });
});

describe("selectKbEntries", () => {
  test("returns [] when corpus empty", () => {
    expect(selectKbEntries([], "anything", 5)).toEqual([]);
  });

  test("returns [] when n=0", () => {
    expect(selectKbEntries([kb("a", "x")], "anything", 0)).toEqual([]);
  });

  test("ranks higher-overlap entries first", () => {
    const corpus = [
      kb("noise", "completely unrelated topic about gardening"),
      kb("hit", "agent retries on production deployment failure"),
      kb("partial", "deployment pipelines are fun"),
    ];
    const out = selectKbEntries(corpus, "production agent retries deployment", 2);
    expect(out[0].id).toBe("hit");
    expect(out.length).toBe(2);
  });

  test("respects n cap", () => {
    const corpus = Array.from({ length: 20 }, (_, i) => kb(`k${i}`, `text ${i}`));
    expect(selectKbEntries(corpus, "x", 3)).toHaveLength(3);
  });
});
