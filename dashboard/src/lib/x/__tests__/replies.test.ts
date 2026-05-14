import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tmpRoot: string;
const setTmp = (root: string) => {
  tmpRoot = root;
};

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

import {
  appendSuggestion,
  setSuggestionStatus,
  updateSuggestion,
  transitionSuggestion,
  getPending,
  readAll,
  getMutedKeywords,
  addMutedKeyword,
  REPLIES_FILE,
  MUTE_KEYWORDS_FILE,
} from "../replies";
import type { ReplySuggestion } from "../replies";

beforeEach(() => {
  setTmp(mkdtempSync(join(tmpdir(), "x-replies-")));
  mkdirSync(join(tmpRoot, ".openclaw", "dashboard", "x"), { recursive: true });
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function mkSuggestion(overrides: Partial<ReplySuggestion> = {}): ReplySuggestion {
  return {
    id: "s1",
    mentionId: "m1",
    mentionTweetId: "12345",
    authorHandle: "alice",
    authorName: "Alice",
    originalText: "what do you think?",
    originalUrl: "https://x.com/alice/status/12345",
    suggestedReply: "Great point.",
    confidence: 0.7,
    usedKbIds: ["kb-1"],
    status: "pending",
    createdAt: "2026-05-03T10:00:00Z",
    ...overrides,
  };
}

describe("appendSuggestion / readAll", () => {
  test("roundtrips a suggestion through the JSONL file", async () => {
    const s = mkSuggestion();
    await appendSuggestion(s);
    const all = await readAll();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual(s);
  });

  test("readAll returns [] when file does not exist", async () => {
    const all = await readAll();
    expect(all).toEqual([]);
  });

  test("appendSuggestion preserves order (multiple appends)", async () => {
    await appendSuggestion(mkSuggestion({ id: "a", createdAt: "2026-05-03T10:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "b", createdAt: "2026-05-03T11:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "c", createdAt: "2026-05-03T12:00:00Z" }));
    const all = await readAll();
    expect(all.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});

describe("setSuggestionStatus", () => {
  test("updates status field", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1" }));
    const updated = await setSuggestionStatus("s1", "skipped");
    expect(updated?.status).toBe("skipped");
    const all = await readAll();
    expect(all[0].status).toBe("skipped");
  });

  test("sets sentAt when status is sent", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1" }));
    const before = Date.now();
    const updated = await setSuggestionStatus("s1", "sent");
    expect(updated?.status).toBe("sent");
    expect(updated?.sentAt).toBeTruthy();
    const sentAtMs = Date.parse(updated!.sentAt!);
    expect(sentAtMs).toBeGreaterThanOrEqual(before);
    expect(sentAtMs).toBeLessThanOrEqual(Date.now() + 1);
  });

  test("does NOT set sentAt for non-sent statuses", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1" }));
    const updated = await setSuggestionStatus("s1", "skipped");
    expect(updated?.sentAt).toBeUndefined();
  });

  test("records errorMessage when provided", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1" }));
    const updated = await setSuggestionStatus("s1", "error", "rate limited");
    expect(updated?.status).toBe("error");
    expect(updated?.errorMessage).toBe("rate limited");
  });

  test("returns null for unknown id", async () => {
    const updated = await setSuggestionStatus("missing", "sent");
    expect(updated).toBeNull();
  });
});

describe("updateSuggestion", () => {
  test("applies the patch and persists", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1", suggestedReply: "v1" }));
    const updated = await updateSuggestion("s1", (s) => ({ ...s, suggestedReply: "v2" }));
    expect(updated?.suggestedReply).toBe("v2");
    const all = await readAll();
    expect(all[0].suggestedReply).toBe("v2");
  });

  test("returns null for unknown id", async () => {
    const updated = await updateSuggestion("missing", (s) => s);
    expect(updated).toBeNull();
  });
});

describe("transitionSuggestion (BUG-C-10 atomic claim)", () => {
  test("applies patch when current status matches expectedFrom", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1", status: "pending" }));
    const res = await transitionSuggestion("s1", "pending", (s) => ({
      ...s,
      status: "sending",
    }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.suggestion.status).toBe("sending");
    const all = await readAll();
    expect(all[0].status).toBe("sending");
  });

  test("rejects with wrong_status when current status doesn't match", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1", status: "sent" }));
    const res = await transitionSuggestion("s1", "pending", (s) => ({
      ...s,
      status: "sending",
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("wrong_status");
      expect(res.suggestion?.status).toBe("sent");
    }
    const all = await readAll();
    // Status unchanged.
    expect(all[0].status).toBe("sent");
  });

  test("rejects with not_found when id missing", async () => {
    const res = await transitionSuggestion("missing", "pending", (s) => s);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("not_found");
  });

  test("accepts an array of expectedFrom statuses", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1", status: "sending" }));
    const res = await transitionSuggestion(
      "s1",
      ["pending", "sending"],
      (s) => ({ ...s, status: "sent" }),
    );
    expect(res.ok).toBe(true);
  });

  test("two concurrent transitions: only one wins, the other sees wrong_status", async () => {
    await appendSuggestion(mkSuggestion({ id: "s1", status: "pending" }));
    const a = transitionSuggestion("s1", "pending", (s) => ({
      ...s,
      status: "sending",
    }));
    const b = transitionSuggestion("s1", "pending", (s) => ({
      ...s,
      status: "sending",
    }));
    const [resA, resB] = await Promise.all([a, b]);
    const oks = [resA.ok, resB.ok].sort();
    expect(oks).toEqual([false, true]);
    const loser = resA.ok ? resB : resA;
    if (!loser.ok) expect(loser.reason).toBe("wrong_status");
  });
});

describe("getPending", () => {
  test("returns only pending suggestions, newest first by createdAt", async () => {
    await appendSuggestion(mkSuggestion({ id: "old", createdAt: "2026-05-01T10:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "new", createdAt: "2026-05-03T10:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "mid", createdAt: "2026-05-02T10:00:00Z" }));
    await appendSuggestion(
      mkSuggestion({ id: "sent", createdAt: "2026-05-04T10:00:00Z", status: "sent" }),
    );
    const pending = await getPending();
    expect(pending.map((s) => s.id)).toEqual(["new", "mid", "old"]);
  });

  test("respects limit", async () => {
    await appendSuggestion(mkSuggestion({ id: "a", createdAt: "2026-05-01T10:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "b", createdAt: "2026-05-02T10:00:00Z" }));
    await appendSuggestion(mkSuggestion({ id: "c", createdAt: "2026-05-03T10:00:00Z" }));
    const pending = await getPending(2);
    expect(pending).toHaveLength(2);
    expect(pending.map((s) => s.id)).toEqual(["c", "b"]);
  });

  test("returns [] when no pending entries exist", async () => {
    await appendSuggestion(
      mkSuggestion({ id: "a", status: "sent", createdAt: "2026-05-01T10:00:00Z" }),
    );
    const pending = await getPending();
    expect(pending).toEqual([]);
  });
});

describe("getMutedKeywords", () => {
  test("returns [] when file does not exist", async () => {
    const kws = await getMutedKeywords();
    expect(kws).toEqual([]);
  });

  test("returns trimmed non-empty lines", async () => {
    writeFileSync(MUTE_KEYWORDS_FILE(), "  spam\nphishing  \n\n  \nads\n", "utf8");
    const kws = await getMutedKeywords();
    expect(kws).toEqual(["spam", "phishing", "ads"]);
  });
});

describe("addMutedKeyword", () => {
  test("creates the file when missing", async () => {
    expect(existsSync(MUTE_KEYWORDS_FILE())).toBe(false);
    await addMutedKeyword("spam");
    expect(existsSync(MUTE_KEYWORDS_FILE())).toBe(true);
    const kws = await getMutedKeywords();
    expect(kws).toEqual(["spam"]);
  });

  test("appends a new keyword to existing file", async () => {
    await addMutedKeyword("spam");
    await addMutedKeyword("phishing");
    const kws = await getMutedKeywords();
    expect(kws).toEqual(["spam", "phishing"]);
  });

  test("dedupes case-insensitively (Foo present, foo skipped)", async () => {
    await addMutedKeyword("Foo");
    await addMutedKeyword("foo");
    await addMutedKeyword("FOO");
    const kws = await getMutedKeywords();
    expect(kws).toEqual(["Foo"]);
  });

  test("trims whitespace before checking dedupe", async () => {
    await addMutedKeyword("spam");
    await addMutedKeyword("  spam  ");
    const kws = await getMutedKeywords();
    expect(kws).toEqual(["spam"]);
  });
});

// Reference imports so the env mock hook is wired.
void REPLIES_FILE;
