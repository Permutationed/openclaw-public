import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import {
  assertSafeSlug,
  campaignDir,
  createCampaign,
  listCampaigns,
  getCampaign,
  runCampaign,
  getReplyStats,
  matchReplyToCampaign,
  pauseCampaign,
  resumeCampaign,
  deleteCampaign,
  type CampaignsDeps,
  type CampaignConfig,
  type ResearchedRow,
} from "../campaigns";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpRoot(): string {
  return join(tmpdir(), `openclaw-email-campaigns-${randomBytes(6).toString("hex")}`);
}

async function rmrf(p: string): Promise<void> {
  try {
    await fs.rm(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

async function readJsonl<T>(path: string): Promise<T[]> {
  try {
    const text = await fs.readFile(path, "utf8");
    return text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as T);
  } catch {
    return [];
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await fs.readFile(path, "utf8")) as T;
}

function fakeInvoke(text: string) {
  return mock(async (_args: { modelId: string; prompt: string; maxTokens?: number }) => ({
    text,
    inputTokens: 50,
    outputTokens: 20,
  }));
}

function fakeSendOk() {
  return mock(async (_input: { to: string[]; subject: string; body: string; fromAccount?: string }) => ({
    ok: true as const,
    messageId: `msg-${randomBytes(4).toString("hex")}`,
  }));
}

// ---------------------------------------------------------------------------

describe("email campaigns lib", () => {
  let root: string;
  let baseDeps: CampaignsDeps;

  beforeEach(async () => {
    root = tmpRoot();
    await fs.mkdir(root, { recursive: true });
    baseDeps = {
      rootDir: root,
      now: () => new Date("2026-05-04T12:00:00.000Z"),
      sendViaOutlook: fakeSendOk(),
      invoke: fakeInvoke("This campaign is about scheduling intros."),
    };
  });

  afterEach(async () => {
    await rmrf(root);
  });

  describe("campaignDir()", () => {
    test("uses rootDir override when provided in deps", () => {
      const dir = campaignDir("acme-launch", { rootDir: root });
      expect(dir).toBe(join(root, "acme-launch"));
    });

    // ---------------------------------------------------------------
    // B-3: path traversal via the [slug] route param
    // ---------------------------------------------------------------
    test("B-3: campaignDir rejects '..' segments", () => {
      expect(() => campaignDir("../../etc/passwd", { rootDir: root })).toThrow(/slug/);
    });
    test("B-3: campaignDir rejects forward and back slashes", () => {
      expect(() => campaignDir("foo/bar", { rootDir: root })).toThrow(/slug/);
      expect(() => campaignDir("foo\\bar", { rootDir: root })).toThrow(/slug/);
    });
    test("B-3: campaignDir rejects empty / leading-hyphen / uppercase slugs", () => {
      expect(() => campaignDir("", { rootDir: root })).toThrow(/slug/);
      expect(() => campaignDir("-leading", { rootDir: root })).toThrow(/slug/);
      expect(() => campaignDir("UpperCase", { rootDir: root })).toThrow(/slug/);
    });
    test("B-3: assertSafeSlug accepts canonical slugs", () => {
      expect(() => assertSafeSlug("acme-launch")).not.toThrow();
      expect(() => assertSafeSlug("acme-20260504-ab12")).not.toThrow();
      expect(() => assertSafeSlug("a")).not.toThrow();
    });
    test("B-3: deleteCampaign refuses to traverse outside the campaigns root", async () => {
      // Pre-create a sibling directory that an attacker would try to wipe.
      const sibling = join(root, "..", "victim-dir");
      await fs.mkdir(sibling, { recursive: true });
      await fs.writeFile(join(sibling, "important.txt"), "do-not-delete");
      try {
        await expect(
          deleteCampaign("../victim-dir", { rootDir: root }),
        ).rejects.toThrow(/slug/);
        // The victim dir must still exist + still hold its content.
        const txt = await fs.readFile(join(sibling, "important.txt"), "utf8");
        expect(txt).toBe("do-not-delete");
      } finally {
        await rmrf(sibling);
      }
    });
    test("B-3: getCampaign returns null for a traversal slug instead of reading the parent dir", async () => {
      // loadConfig swallows unknown errors → null. This is a safe outcome
      // (no traversal, no data leak) even when assertSafeSlug throws
      // inside the path-build helpers.
      const got = await getCampaign("..", { rootDir: root });
      expect(got).toBeNull();
    });
  });

  describe("createCampaign", () => {
    test("writes config.json, roster.csv, and researched.jsonl; returns slug", async () => {
      const result = await createCampaign(
        {
          name: "Acme Launch",
          fromAccount: "owner@astraea.example",
          template: { subject: "Hi {{name}}", body: "Hey {{name}} at {{company}}" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "Jane Doe", email: "jane@acme.com", company: "Acme" },
              { name: "Bob", email: "bob@beta.io", company: "Beta" },
            ],
          },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );

      expect(result.slug).toBe("acme-launch");
      const dir = join(root, "acme-launch");
      const config = await readJson<CampaignConfig>(join(dir, "config.json"));
      expect(config.slug).toBe("acme-launch");
      expect(config.name).toBe("Acme Launch");
      expect(config.fromAccount).toBe("owner@astraea.example");
      expect(config.status).toBe("active");
      expect(config.template.subject).toBe("Hi {{name}}");
      expect(config.sendMode).toEqual({ kind: "now" });

      const rosterCsv = await fs.readFile(join(dir, "roster.csv"), "utf8");
      expect(rosterCsv.split("\n")[0]).toContain("name");
      expect(rosterCsv).toContain("jane@acme.com");
      expect(rosterCsv).toContain("Acme");

      const rows = await readJsonl<ResearchedRow>(join(dir, "researched.jsonl"));
      expect(rows).toHaveLength(2);
      expect(rows[0]?.email).toBe("jane@acme.com");
      // {{name}} substitution must happen
      expect(rows[0]?.subject).toBe("Hi Jane Doe");
      expect(rows[0]?.body).toBe("Hey Jane Doe at Acme");
    });

    test("CSV audience: parses headers + extras; preserves arbitrary columns", async () => {
      const csv =
        "name,email,company,role\nJane,jane@acme.com,Acme,VP Sales\nBob,bob@beta.io,Beta,Director\n";
      const result = await createCampaign(
        {
          name: "From CSV",
          fromAccount: "owner@astraea.example",
          template: { subject: "S", body: "B {{role}}" },
          audience: { kind: "csv", csvText: csv },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const dir = join(root, result.slug);
      const rows = await readJsonl<ResearchedRow>(join(dir, "researched.jsonl"));
      expect(rows).toHaveLength(2);
      // {{role}} comes from extras
      expect(rows[0]?.body).toBe("B VP Sales");
      // roster preserves the extra column
      const rosterCsv = await fs.readFile(join(dir, "roster.csv"), "utf8");
      expect(rosterCsv.split("\n")[0]).toContain("role");
      expect(rosterCsv).toContain("VP Sales");
    });

    test("duplicate names get a timestamp suffix", async () => {
      const a = await createCampaign(
        {
          name: "My Campaign",
          fromAccount: "x@y.z",
          template: { subject: "s", body: "b" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const b = await createCampaign(
        {
          name: "My Campaign",
          fromAccount: "x@y.z",
          template: { subject: "s", body: "b" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      expect(a.slug).toBe("my-campaign");
      expect(b.slug).toMatch(/^my-campaign-/);
      expect(b.slug).not.toBe(a.slug);
    });

    test("scheduled sendMode persists into config.json", async () => {
      const { slug } = await createCampaign(
        {
          name: "Scheduled One",
          fromAccount: "x@y.z",
          template: { subject: "s", body: "b" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@b.c" }] },
          sendMode: { kind: "scheduled", at: "2026-06-01T12:00:00.000Z" },
        },
        baseDeps,
      );
      const config = await readJson<CampaignConfig>(join(root, slug, "config.json"));
      expect(config.sendMode).toEqual({ kind: "scheduled", at: "2026-06-01T12:00:00.000Z" });
    });

    test("custom personalize hook is awaited per-row", async () => {
      const personalize = mock(async (_t: { subject: string; body: string }, row: { name: string; email: string }) => ({
        subject: `Hi ${row.name}`,
        body: `Custom body for ${row.email}`,
      }));
      const { slug } = await createCampaign(
        {
          name: "Custom Personalize",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@b.c" },
              { name: "B", email: "b@c.d" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, personalize },
      );
      expect(personalize).toHaveBeenCalledTimes(2);
      const rows = await readJsonl<ResearchedRow>(join(root, slug, "researched.jsonl"));
      expect(rows[0]?.body).toBe("Custom body for a@b.c");
    });

    test("rejects empty name", async () => {
      await expect(
        createCampaign(
          {
            name: "",
            fromAccount: "x@y.z",
            template: { subject: "s", body: "b" },
            audience: { kind: "rosterRows", rows: [] },
            sendMode: { kind: "now" },
          },
          baseDeps,
        ),
      ).rejects.toThrow(/name/);
    });
  });

  describe("listCampaigns", () => {
    test("returns empty array if root dir doesn't exist", async () => {
      const empty = await listCampaigns({ rootDir: join(root, "missing") });
      expect(empty).toEqual([]);
    });

    test("returns summaries with computed sent/replied stats", async () => {
      const { slug } = await createCampaign(
        {
          name: "List Demo",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@b.c" },
              { name: "B", email: "b@c.d" },
            ],
          },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      // Pretend we sent one and got one reply.
      const dir = join(root, slug);
      await fs.appendFile(
        join(dir, "sent.jsonl"),
        JSON.stringify({ email: "a@b.c", name: "A", subject: "S", sentAt: new Date().toISOString(), fromAccount: "x@y.z", ok: true }) + "\n",
      );
      await fs.appendFile(
        join(dir, "replies.jsonl"),
        JSON.stringify({ email: "a@b.c", threadId: "t1", receivedAt: new Date().toISOString(), subject: "Re: S", matchedBy: "subject+email" }) + "\n",
      );

      const list = await listCampaigns(baseDeps);
      expect(list).toHaveLength(1);
      const s = list[0]!;
      expect(s.slug).toBe(slug);
      expect(s.sent).toBe(1);
      expect(s.replied).toBe(1);
      expect(s.replyRatePct).toBe(100);
      expect(s.aiDescription).toBeTruthy();
      expect(s.fromAccount).toBe("x@y.z");
    });

    test("status: scheduled when sendMode.scheduled and no sent rows", async () => {
      await createCampaign(
        {
          name: "Future",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@b.c" }] },
          sendMode: { kind: "scheduled", at: "2026-07-01T00:00:00.000Z" },
        },
        baseDeps,
      );
      const list = await listCampaigns(baseDeps);
      expect(list[0]?.status).toBe("scheduled");
    });

    test("status: completed when all roster rows in sent.jsonl", async () => {
      const { slug } = await createCampaign(
        {
          name: "Done",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@b.c" },
              { name: "B", email: "b@c.d" },
            ],
          },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const dir = join(root, slug);
      const isoNow = new Date().toISOString();
      await fs.appendFile(
        join(dir, "sent.jsonl"),
        JSON.stringify({ email: "a@b.c", name: "A", subject: "S", sentAt: isoNow, fromAccount: "x@y.z", ok: true }) + "\n",
      );
      await fs.appendFile(
        join(dir, "sent.jsonl"),
        JSON.stringify({ email: "b@c.d", name: "B", subject: "S", sentAt: isoNow, fromAccount: "x@y.z", ok: true }) + "\n",
      );
      const list = await listCampaigns(baseDeps);
      expect(list[0]?.status).toBe("completed");
    });

    test("status: paused when config.status === 'paused' (overrides others)", async () => {
      const { slug } = await createCampaign(
        {
          name: "Paused One",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@b.c" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      await pauseCampaign(slug, baseDeps);
      const list = await listCampaigns(baseDeps);
      expect(list[0]?.status).toBe("paused");
    });

    test("status: active is the default", async () => {
      await createCampaign(
        {
          name: "Active One",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@b.c" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const list = await listCampaigns(baseDeps);
      expect(list[0]?.status).toBe("active");
    });
  });

  describe("getCampaign", () => {
    test("returns null for missing slug", async () => {
      const got = await getCampaign("does-not-exist", baseDeps);
      expect(got).toBeNull();
    });

    test("returns CampaignDetail with template + roster + sent/replies", async () => {
      const { slug } = await createCampaign(
        {
          name: "Detail",
          fromAccount: "x@y.z",
          template: { subject: "Hi {{name}}", body: "Hello {{name}}" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@b.c", company: "Acme" },
              { name: "B", email: "b@c.d", company: "Beta" },
            ],
          },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const detail = await getCampaign(slug, baseDeps);
      expect(detail).not.toBeNull();
      expect(detail?.template.subject).toBe("Hi {{name}}");
      expect(detail?.roster).toHaveLength(2);
      expect(detail?.roster[0]?.email).toBe("a@b.c");
      expect(detail?.researched).toHaveLength(2);
      expect(detail?.sentEntries).toEqual([]);
      expect(detail?.replies).toEqual([]);
      expect(detail?.sent).toBe(0);
    });
  });

  describe("runCampaign", () => {
    test("calls sendViaOutlook for each researched row, appends sent.jsonl", async () => {
      const send = fakeSendOk();
      const { slug } = await createCampaign(
        {
          name: "Run Me",
          fromAccount: "x@y.z",
          template: { subject: "S {{name}}", body: "B {{name}}" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "Alice", email: "alice@a.com" },
              { name: "Bob", email: "bob@b.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      const result = await runCampaign(slug, undefined, {
        ...baseDeps,
        sendViaOutlook: send,
        // Skip the 1s delay in tests by injecting a fast sleeper.
        sleep: async () => {},
      });
      expect(result.status).toBe("sent");
      expect(send).toHaveBeenCalledTimes(2);
      const arg0 = send.mock.calls[0]?.[0];
      expect(arg0?.to).toEqual(["alice@a.com"]);
      expect(arg0?.subject).toBe("S Alice");
      expect(arg0?.fromAccount).toBe("x@y.z");

      const sent = await readJsonl<{ email: string; ok: boolean }>(
        join(root, slug, "sent.jsonl"),
      );
      expect(sent).toHaveLength(2);
      expect(sent.every((r) => r.ok)).toBe(true);
    });

    test("logs failure to sent.jsonl on send error and continues", async () => {
      let n = 0;
      const send = mock(async (_input: { to: string[]; subject: string; body: string }) => {
        n += 1;
        if (n === 1) return { ok: false as const, error: "smtp down" };
        return { ok: true as const, messageId: "ok" };
      });
      const { slug } = await createCampaign(
        {
          name: "Mixed Run",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@a.com" },
              { name: "B", email: "b@b.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      await runCampaign(slug, undefined, {
        ...baseDeps,
        sendViaOutlook: send,
        sleep: async () => {},
      });
      const sent = await readJsonl<{ email: string; ok: boolean; error?: string }>(
        join(root, slug, "sent.jsonl"),
      );
      expect(sent).toHaveLength(2);
      expect(sent[0]?.ok).toBe(false);
      expect(sent[0]?.error).toBe("smtp down");
      expect(sent[1]?.ok).toBe(true);
    });

    test("BUG-B-2: second call skips recipients already in sent.jsonl with ok:true (no duplicate sends)", async () => {
      const send = fakeSendOk();
      const { slug } = await createCampaign(
        {
          name: "Idempotent Run",
          fromAccount: "x@y.z",
          template: { subject: "S {{name}}", body: "B {{name}}" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "Alice", email: "alice@a.com" },
              { name: "Bob", email: "bob@b.com" },
              { name: "Carol", email: "carol@c.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      const runDeps = {
        ...baseDeps,
        sendViaOutlook: send,
        sleep: async () => {},
      };
      const r1 = await runCampaign(slug, undefined, runDeps);
      expect(r1.status).toBe("sent");
      expect(r1.sent).toBe(3);
      expect(send).toHaveBeenCalledTimes(3);

      // Second call must NOT re-send anyone.
      const r2 = await runCampaign(slug, undefined, runDeps);
      expect(r2.status).toBe("sent");
      expect(r2.sent).toBe(0);
      expect(r2.skipped).toBe(3);
      expect(send).toHaveBeenCalledTimes(3); // unchanged

      // sent.jsonl shows exactly 3 rows total, not 6.
      const sent = await readJsonl<{ email: string; ok: boolean }>(
        join(root, slug, "sent.jsonl"),
      );
      expect(sent).toHaveLength(3);
      const emails = sent.map((r) => r.email).sort();
      expect(emails).toEqual(["alice@a.com", "bob@b.com", "carol@c.com"]);
    });

    test("BUG-B-2: previously-failed rows are retried on subsequent runs (not skipped)", async () => {
      let n = 0;
      const send = mock(async (input: { to: string[] }) => {
        n += 1;
        // First call fails, all subsequent calls succeed.
        if (n === 1) return { ok: false as const, error: "transient" };
        return { ok: true as const, messageId: `m-${input.to[0]}` };
      });
      const { slug } = await createCampaign(
        {
          name: "Retry Failed",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@a.com" },
              { name: "B", email: "b@b.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      const runDeps = {
        ...baseDeps,
        sendViaOutlook: send,
        sleep: async () => {},
      };
      const r1 = await runCampaign(slug, undefined, runDeps);
      expect(r1.sent).toBe(1);
      expect(r1.failed).toBe(1);

      const r2 = await runCampaign(slug, undefined, runDeps);
      // a@a.com (failed) should be retried; b@b.com should be skipped.
      expect(r2.sent).toBe(1);
      expect(r2.skipped).toBe(1);

      const sent = await readJsonl<{ email: string; ok: boolean }>(
        join(root, slug, "sent.jsonl"),
      );
      // 3 rows: original failure + original success + retry success.
      expect(sent).toHaveLength(3);
      const okByEmail = new Map<string, number>();
      for (const r of sent) {
        if (r.ok) okByEmail.set(r.email, (okByEmail.get(r.email) ?? 0) + 1);
      }
      expect(okByEmail.get("a@a.com")).toBe(1);
      expect(okByEmail.get("b@b.com")).toBe(1);
    });

    test("BUG-B-2: concurrent runs of the same slug — only one iterates; the other returns early", async () => {
      // A send that takes long enough to ensure the second runCampaign call
      // observes the in-flight guard. We resolve manually so the test stays
      // deterministic.
      let resolveFirstSend!: (v: { ok: true; messageId: string }) => void;
      let pendingPromise: Promise<{ ok: true; messageId: string }> | null = null;
      let sendCalls = 0;
      const send = mock(async (input: { to: string[] }) => {
        sendCalls += 1;
        if (sendCalls === 1) {
          pendingPromise = new Promise<{ ok: true; messageId: string }>((resolve) => {
            resolveFirstSend = resolve;
          });
          return pendingPromise;
        }
        return { ok: true as const, messageId: `m-${input.to[0]}` };
      });

      const { slug } = await createCampaign(
        {
          name: "Concurrent Run",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@a.com" },
              { name: "B", email: "b@b.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      const runDeps = {
        ...baseDeps,
        sendViaOutlook: send,
        sleep: async () => {},
      };

      // Kick off the first run; it parks on the first send.
      const p1 = runCampaign(slug, undefined, runDeps);
      // Wait until the first send() has actually been called — that proves
      // runCampaign reached the guarded loop and set the in-progress flag.
      const waitStart = Date.now();
      while (sendCalls === 0) {
        await new Promise((r) => setTimeout(r, 5));
        if (Date.now() - waitStart > 2000) {
          throw new Error("first send was never reached within 2s");
        }
      }

      // Second run while the first is mid-flight: must return early.
      const r2 = await runCampaign(slug, undefined, runDeps);
      expect(r2.status).toBe("skipped");
      expect(r2.ok).toBe(false);
      expect(r2.error).toBe("campaign run already in progress");
      expect(r2.sent ?? 0).toBe(0);

      // Now release the first run's first send; let it complete.
      resolveFirstSend({ ok: true, messageId: "m1" });
      const r1 = await p1;
      expect(r1.status).toBe("sent");
      expect(r1.sent).toBe(2);

      // Total send calls should be exactly 2 (one per recipient, one run).
      expect(sendCalls).toBe(2);
      const sent = await readJsonl<{ email: string; ok: boolean }>(
        join(root, slug, "sent.jsonl"),
      );
      expect(sent).toHaveLength(2);
    });

    test("scheduled sendMode writes pending-runs.json and does NOT call send", async () => {
      const send = fakeSendOk();
      const { slug } = await createCampaign(
        {
          name: "Sched Run",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        { ...baseDeps, sendViaOutlook: send },
      );
      const result = await runCampaign(
        slug,
        { kind: "scheduled", at: "2026-08-01T12:00:00.000Z" },
        { ...baseDeps, sendViaOutlook: send, sleep: async () => {} },
      );
      expect(result.status).toBe("scheduled");
      expect(send).toHaveBeenCalledTimes(0);
      const pending = await readJson<{ at: string }>(
        join(root, slug, "pending-runs.json"),
      );
      expect(pending.at).toBe("2026-08-01T12:00:00.000Z");
    });
  });

  describe("getReplyStats", () => {
    test("computes reply rate to 1 decimal", async () => {
      const { slug } = await createCampaign(
        {
          name: "Reply Rate",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: {
            kind: "rosterRows",
            rows: [
              { name: "A", email: "a@a.com" },
              { name: "B", email: "b@b.com" },
              { name: "C", email: "c@c.com" },
            ],
          },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const dir = join(root, slug);
      const isoNow = new Date().toISOString();
      for (const e of ["a@a.com", "b@b.com", "c@c.com"]) {
        await fs.appendFile(
          join(dir, "sent.jsonl"),
          JSON.stringify({ email: e, name: e, subject: "S", sentAt: isoNow, fromAccount: "x@y.z", ok: true }) + "\n",
        );
      }
      await fs.appendFile(
        join(dir, "replies.jsonl"),
        JSON.stringify({ email: "a@a.com", threadId: "t1", receivedAt: isoNow, subject: "Re: S", matchedBy: "header" }) + "\n",
      );
      const stats = await getReplyStats(slug, baseDeps);
      expect(stats.sent).toBe(3);
      expect(stats.replied).toBe(1);
      expect(stats.replyRatePct).toBe(33.3);
      expect(stats.aiSummary).toBeTruthy();
    });

    test("returns 0 reply rate when sent is 0", async () => {
      const { slug } = await createCampaign(
        {
          name: "Empty Stats",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const stats = await getReplyStats(slug, baseDeps);
      expect(stats.sent).toBe(0);
      expect(stats.replied).toBe(0);
      expect(stats.replyRatePct).toBe(0);
    });

    test("aiSummary is cached on second call (invoke called once)", async () => {
      const invoke = fakeInvoke("Cached summary text.");
      const deps: CampaignsDeps = { ...baseDeps, invoke };
      const { slug } = await createCampaign(
        {
          name: "Cache Test",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        deps,
      );
      const a = await getReplyStats(slug, deps);
      const b = await getReplyStats(slug, deps);
      expect(a.aiSummary).toBe(b.aiSummary);
      // Once during create, then once during the first stats call, but the
      // second stats call must NOT re-invoke. The createCampaign path itself
      // doesn't generate the summary — only stats does.
      // (Implementation may or may not seed during create; we just assert
      // that the second stats call uses cache.)
      const callsAfterFirst = invoke.mock.calls.length;
      await getReplyStats(slug, deps);
      expect(invoke.mock.calls.length).toBe(callsAfterFirst);
    });

    test("aiSummary cache regenerates after >24h", async () => {
      const invoke = fakeInvoke("First summary");
      let now = new Date("2026-05-01T00:00:00.000Z");
      const deps: CampaignsDeps = { ...baseDeps, invoke, now: () => now };
      const { slug } = await createCampaign(
        {
          name: "TTL Test",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        deps,
      );
      await getReplyStats(slug, deps);
      const callsAfterFirst = invoke.mock.calls.length;

      // Advance clock 25h
      now = new Date("2026-05-02T01:00:00.000Z");
      await getReplyStats(slug, deps);
      expect(invoke.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    });
  });

  describe("matchReplyToCampaign", () => {
    test("header match wins via X-Openclaw-Campaign", async () => {
      const { slug } = await createCampaign(
        {
          name: "Hdr Match",
          fromAccount: "x@y.z",
          template: { subject: "Outreach S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const result = await matchReplyToCampaign(
        {
          fromEmail: "stranger@elsewhere.io",
          subject: "Totally unrelated",
          headers: { "x-openclaw-campaign": slug },
          threadId: "tX",
          receivedAt: new Date().toISOString(),
        },
        baseDeps,
      );
      expect(result?.slug).toBe(slug);
      expect(result?.matchedBy).toBe("header");
      // append happened
      const replies = await readJsonl<{ matchedBy: string }>(
        join(root, slug, "replies.jsonl"),
      );
      expect(replies).toHaveLength(1);
      expect(replies[0]?.matchedBy).toBe("header");
    });

    test("subject+email match when sender is in sent.jsonl and subject starts with Re:", async () => {
      const { slug } = await createCampaign(
        {
          name: "Subj Match",
          fromAccount: "x@y.z",
          template: { subject: "Hello", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      // Mark alice as sent.
      const dir = join(root, slug);
      await fs.appendFile(
        join(dir, "sent.jsonl"),
        JSON.stringify({
          email: "alice@a.com",
          name: "A",
          subject: "Hello",
          sentAt: new Date().toISOString(),
          fromAccount: "x@y.z",
          ok: true,
        }) + "\n",
      );
      const result = await matchReplyToCampaign(
        {
          fromEmail: "alice@a.com",
          subject: "Re: Hello",
          headers: {},
          threadId: "tA",
          receivedAt: new Date().toISOString(),
        },
        baseDeps,
      );
      expect(result?.slug).toBe(slug);
      expect(result?.matchedBy).toBe("subject+email");
    });

    test("no match returns null", async () => {
      await createCampaign(
        {
          name: "No Match",
          fromAccount: "x@y.z",
          template: { subject: "Hello", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const result = await matchReplyToCampaign(
        {
          fromEmail: "stranger@elsewhere.io",
          subject: "Totally fresh subject",
          headers: {},
          threadId: "tZ",
          receivedAt: new Date().toISOString(),
        },
        baseDeps,
      );
      expect(result).toBeNull();
    });

    test("C#7: appendReply is idempotent on (threadId, receivedAt)", async () => {
      const { slug } = await createCampaign(
        {
          name: "Dedupe",
          fromAccount: "x@y.z",
          template: { subject: "Hello", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const dir = join(root, slug);
      await fs.appendFile(
        join(dir, "sent.jsonl"),
        JSON.stringify({
          email: "alice@a.com",
          name: "A",
          subject: "Hello",
          sentAt: "2026-05-04T11:00:00Z",
          fromAccount: "x@y.z",
          ok: true,
        }) + "\n",
      );
      const reply = {
        fromEmail: "alice@a.com",
        subject: "Re: Hello",
        headers: {},
        threadId: "tDup",
        receivedAt: "2026-05-04T12:00:00Z",
      };
      // Two matcher passes for the same incoming message.
      await matchReplyToCampaign(reply, baseDeps);
      await matchReplyToCampaign(reply, baseDeps);
      const replies = await readJsonl<{ threadId: string; receivedAt: string }>(
        join(dir, "replies.jsonl"),
      );
      expect(replies).toHaveLength(1);
      expect(replies[0]?.threadId).toBe("tDup");
    });

    test("C#8: ambiguous (recipient,subject) across two campaigns refuses to attribute", async () => {
      // Two campaigns, both sent the same subject to the same recipient.
      const a = await createCampaign(
        {
          name: "Camp A",
          fromAccount: "x@y.z",
          template: { subject: "Quick question", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const b = await createCampaign(
        {
          name: "Camp B",
          fromAccount: "x@y.z",
          template: { subject: "Quick question", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      // Both mark alice as sent at the SAME time → cannot tie-break.
      const sameSentAt = "2026-05-04T11:00:00Z";
      for (const slug of [a.slug, b.slug]) {
        await fs.appendFile(
          join(root, slug, "sent.jsonl"),
          JSON.stringify({
            email: "alice@a.com",
            name: "A",
            subject: "Quick question",
            sentAt: sameSentAt,
            fromAccount: "x@y.z",
            ok: true,
          }) + "\n",
        );
      }
      const result = await matchReplyToCampaign(
        {
          fromEmail: "alice@a.com",
          subject: "Re: Quick question",
          headers: {},
          threadId: "tAmbig",
          receivedAt: "2026-05-04T12:00:00Z",
        },
        baseDeps,
      );
      expect(result).toBeNull();
      // Confirm no replies row was appended to either campaign.
      const repliesA = await readJsonl(join(root, a.slug, "replies.jsonl"));
      const repliesB = await readJsonl(join(root, b.slug, "replies.jsonl"));
      expect(repliesA).toHaveLength(0);
      expect(repliesB).toHaveLength(0);
    });

    test("C#8: when sentAt differs, latest-not-after-reply wins", async () => {
      const a = await createCampaign(
        {
          name: "Older",
          fromAccount: "x@y.z",
          template: { subject: "Quick question", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const b = await createCampaign(
        {
          name: "Newer",
          fromAccount: "x@y.z",
          template: { subject: "Quick question", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "alice@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      await fs.appendFile(
        join(root, a.slug, "sent.jsonl"),
        JSON.stringify({
          email: "alice@a.com",
          name: "A",
          subject: "Quick question",
          sentAt: "2026-04-01T11:00:00Z",
          fromAccount: "x@y.z",
          ok: true,
        }) + "\n",
      );
      await fs.appendFile(
        join(root, b.slug, "sent.jsonl"),
        JSON.stringify({
          email: "alice@a.com",
          name: "A",
          subject: "Quick question",
          sentAt: "2026-05-01T11:00:00Z",
          fromAccount: "x@y.z",
          ok: true,
        }) + "\n",
      );
      const result = await matchReplyToCampaign(
        {
          fromEmail: "alice@a.com",
          subject: "Re: Quick question",
          headers: {},
          threadId: "tTie",
          receivedAt: "2026-05-04T12:00:00Z",
        },
        baseDeps,
      );
      // Reply received after both sends — most recent send (b) wins.
      expect(result?.slug).toBe(b.slug);
    });
  });

  describe("C#1: concurrent createCampaign uniqueness", () => {
    test("two parallel creates with the same name return distinct slugs", async () => {
      const opts = {
        name: "Race Me",
        fromAccount: "x@y.z",
        template: { subject: "S", body: "B" },
        audience: {
          kind: "rosterRows" as const,
          rows: [{ name: "A", email: "a@a.com" }],
        },
        sendMode: { kind: "now" as const },
      };
      const [r1, r2] = await Promise.all([
        createCampaign(opts, baseDeps),
        createCampaign(opts, baseDeps),
      ]);
      expect(r1.slug).not.toBe(r2.slug);
      // Both campaign dirs exist independently.
      const c1 = await readJson<CampaignConfig>(join(root, r1.slug, "config.json"));
      const c2 = await readJson<CampaignConfig>(join(root, r2.slug, "config.json"));
      expect(c1.slug).toBe(r1.slug);
      expect(c2.slug).toBe(r2.slug);
    });

    test("five parallel creates all yield unique slugs", async () => {
      const opts = {
        name: "Stress",
        fromAccount: "x@y.z",
        template: { subject: "S", body: "B" },
        audience: {
          kind: "rosterRows" as const,
          rows: [{ name: "A", email: "a@a.com" }],
        },
        sendMode: { kind: "now" as const },
      };
      const results = await Promise.all(
        Array.from({ length: 5 }, () => createCampaign(opts, baseDeps)),
      );
      const slugs = new Set(results.map((r) => r.slug));
      expect(slugs.size).toBe(5);
    });
  });

  describe("pause/resume/delete", () => {
    test("pauseCampaign sets status to paused; resumeCampaign sets it back to active", async () => {
      const { slug } = await createCampaign(
        {
          name: "Pausable",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      await pauseCampaign(slug, baseDeps);
      const c1 = await readJson<CampaignConfig>(join(root, slug, "config.json"));
      expect(c1.status).toBe("paused");
      await resumeCampaign(slug, baseDeps);
      const c2 = await readJson<CampaignConfig>(join(root, slug, "config.json"));
      expect(c2.status).toBe("active");
    });

    test("deleteCampaign removes the campaign directory", async () => {
      const { slug } = await createCampaign(
        {
          name: "Deletable",
          fromAccount: "x@y.z",
          template: { subject: "S", body: "B" },
          audience: { kind: "rosterRows", rows: [{ name: "A", email: "a@a.com" }] },
          sendMode: { kind: "now" },
        },
        baseDeps,
      );
      const dir = join(root, slug);
      await deleteCampaign(slug, baseDeps);
      let exists = true;
      try {
        await fs.stat(dir);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    });
  });
});
