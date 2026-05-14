import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Redirect every store path under a fresh tmpdir per test run by mocking
// the env module BEFORE importing the store module. bun's mock.module is
// hoisted automatically.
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

// Now import the module under test — it will see the mocked env.
import {
  appendNewLikes,
  addKbEntry,
  appendDraft,
  findNewestLikeId,
  newId,
  readDrafts,
  readSettings,
  readSettingsOrDefault,
  SettingsCorruptError,
  setKbStatus,
  transitionDraft,
  writeSettings,
  SETTINGS_FILE,
  LIKES_FILE,
} from "../store";
import type { Draft, KbEntry, RawLike } from "../types";

beforeEach(() => {
  setTmp(mkdtempSync(join(tmpdir(), "x-likes-store-")));
  mkdirSync(join(tmpRoot, ".openclaw", "dashboard", "x-likes"), {
    recursive: true,
  });
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ──────────────────────── findNewestLikeId (BUG-A5-11) ────────────────────────

describe("findNewestLikeId", () => {
  test("returns undefined when no likes stored", async () => {
    expect(await findNewestLikeId()).toBeUndefined();
  });

  test("returns the numerically-largest tweetId, not the last appended", async () => {
    // Snowflake IDs grow over time. If the scraper appends in oldest-first
    // order within a batch, the LAST row is actually the OLDEST of the
    // recent batch. The fix uses BigInt comparison to find the actual newest.
    const likes: RawLike[] = [
      mkLike("1900000000000000000"), // newest
      mkLike("1700000000000000000"),
      mkLike("1500000000000000000"), // appended last but oldest
    ];
    await appendNewLikes(likes);
    expect(await findNewestLikeId()).toBe("1900000000000000000");
  });

  test("ignores non-numeric tweetIds without crashing", async () => {
    const likes: RawLike[] = [
      mkLike("1900000000000000000"),
      mkLike("not-a-number"),
    ];
    await appendNewLikes(likes);
    expect(await findNewestLikeId()).toBe("1900000000000000000");
  });

  test("survives a non-numeric FIRST row (POSTFIX-A5-4)", async () => {
    const likes: RawLike[] = [
      mkLike("not-a-number"), // first row, would have crashed BigInt() init
      mkLike("1900000000000000000"),
    ];
    await appendNewLikes(likes);
    expect(await findNewestLikeId()).toBe("1900000000000000000");
  });

  test("returns undefined when ALL rows are non-numeric", async () => {
    await appendNewLikes([mkLike("a"), mkLike("b")]);
    expect(await findNewestLikeId()).toBeUndefined();
  });
});

// ──────────────────────── transitionDraft (BUG-A5-2, BUG-A5-3) ────────────────────────

describe("transitionDraft", () => {
  test("transitions when status matches", async () => {
    const id = newId();
    await appendDraft(mkDraft(id, "pending"));
    const r = await transitionDraft(id, "pending", (d) => ({
      ...d,
      status: "approved",
      approvedAt: "2026-05-03T15:00:00Z",
    }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.draft.status).toBe("approved");
  });

  test("refuses transition when status does not match (prevents reject of sent)", async () => {
    const id = newId();
    await appendDraft(mkDraft(id, "sent"));
    const r = await transitionDraft(id, "pending", (d) => ({
      ...d,
      status: "rejected",
      rejectedAt: "2026-05-03T15:00:00Z",
    }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("wrong_status");
      expect(r.draft?.status).toBe("sent");
    }
  });

  test("returns not_found for unknown id", async () => {
    const r = await transitionDraft("nonexistent", "pending", (d) => d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not_found");
  });

  test("only one of two concurrent transitions wins", async () => {
    // Simulate a double-click: two parallel transitions on the same row,
    // both expecting `pending`. Only one should succeed.
    const id = newId();
    await appendDraft(mkDraft(id, "pending"));
    const [a, b] = await Promise.all([
      transitionDraft(id, "pending", (d) => ({ ...d, status: "approved" })),
      transitionDraft(id, "pending", (d) => ({ ...d, status: "approved" })),
    ]);
    const wins = [a, b].filter((r) => r.ok).length;
    const losses = [a, b].filter((r) => !r.ok).length;
    expect(wins).toBe(1);
    expect(losses).toBe(1);
    const final = (await readDrafts()).find((d) => d.id === id);
    expect(final?.status).toBe("approved");
  });

  test("accepts an array of allowed source statuses", async () => {
    const id = newId();
    await appendDraft(mkDraft(id, "approved"));
    const r = await transitionDraft(id, ["pending", "approved"], (d) => ({
      ...d,
      status: "sent",
    }));
    expect(r.ok).toBe(true);
  });
});

// ──────────────────────── readSettings corruption (BUG-A5-5) ────────────────────────

describe("readSettings — corruption handling", () => {
  test("returns DEFAULT_SETTINGS when file does not exist (legitimate first run)", async () => {
    const s = await readSettings();
    expect(s.enabled).toBe(true);
  });

  test("THROWS SettingsCorruptError when JSON is malformed", async () => {
    writeFileSync(SETTINGS_FILE(), "{not valid json", "utf8");
    let caught: unknown;
    try {
      await readSettings();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SettingsCorruptError);
  });

  test("readSettingsOrDefault returns default on corruption (does NOT throw)", async () => {
    writeFileSync(SETTINGS_FILE(), "{not valid json", "utf8");
    const s = await readSettingsOrDefault();
    expect(s.enabled).toBe(true);
  });

  test("writeSettings overwrites a corrupt file cleanly", async () => {
    writeFileSync(SETTINGS_FILE(), "{not valid json", "utf8");
    const updated = await writeSettings({ enabled: false });
    expect(updated.enabled).toBe(false);
    const after = await readSettings();
    expect(after.enabled).toBe(false);
  });

  test("rejects semantically wrong shapes — enabled as string (POSTFIX-A5-2)", async () => {
    writeFileSync(SETTINGS_FILE(), '{"enabled":"false","updatedAt":"x"}', "utf8");
    let caught: unknown;
    try {
      await readSettings();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SettingsCorruptError);
  });

  test("rejects non-object root (e.g. array)", async () => {
    writeFileSync(SETTINGS_FILE(), "[]", "utf8");
    let caught: unknown;
    try {
      await readSettings();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SettingsCorruptError);
  });

  test("accepts a healthy bool", async () => {
    writeFileSync(
      SETTINGS_FILE(),
      '{"enabled":false,"updatedAt":"2026-05-03T15:00:00Z"}',
      "utf8",
    );
    const s = await readSettings();
    expect(s.enabled).toBe(false);
  });
});

// ──────────────────────── KB status flips (regression) ────────────────────────

describe("setKbStatus", () => {
  test("flips included → excluded with timestamp", async () => {
    const e = await addKbEntry(mkKb("kb-1", "1234567890", "included"));
    expect(e?.status).toBe("included");
    const updated = await setKbStatus("kb-1", "excluded");
    expect(updated?.status).toBe("excluded");
    expect(updated?.excludedAt).toBeTruthy();
  });
  test("flipping back to included sets reincludedAt", async () => {
    await addKbEntry(mkKb("kb-2", "999", "excluded"));
    const updated = await setKbStatus("kb-2", "included");
    expect(updated?.status).toBe("included");
    expect(updated?.reincludedAt).toBeTruthy();
  });
  test("returns null for unknown id", async () => {
    expect(await setKbStatus("missing", "excluded")).toBeNull();
  });
});

// ──────────────────────── appendNewLikes dedupe (regression) ────────────────────────

describe("appendNewLikes", () => {
  test("dedupes by tweetId", async () => {
    await appendNewLikes([mkLike("a")]);
    const second = await appendNewLikes([mkLike("a"), mkLike("b")]);
    expect(second.map((l) => l.tweetId)).toEqual(["b"]);
  });
});

// ──────────────────────── helpers ────────────────────────

function mkLike(tweetId: string): RawLike {
  return {
    tweetId,
    text: `tweet ${tweetId}`,
    authorHandle: "test",
    authorName: "Test",
    mediaCount: 0,
    likedAt: "2026-05-03T15:00:00Z",
    scrapedAt: "2026-05-03T15:00:00Z",
  };
}

function mkKb(id: string, tweetId: string, status: "included" | "excluded"): KbEntry {
  return {
    id,
    tweetId,
    text: `tweet ${tweetId}`,
    authorHandle: "test",
    source: "like",
    status,
    addedAt: "2026-05-03T15:00:00Z",
  };
}

function mkDraft(
  id: string,
  status: "pending" | "approved" | "sent" | "rejected" | "error",
): Draft {
  return {
    id,
    text: "the cleanest moat in vertical AI is solving the long tail",
    status,
    createdAt: "2026-05-03T15:00:00Z",
  };
}

// Reference imports used in helpers — keeps lint happy and hooks env mock.
void LIKES_FILE;
