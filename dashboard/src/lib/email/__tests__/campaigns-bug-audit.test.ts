/**
 * BUG_AUDIT regression tests for email/campaigns.ts.
 * Covers: #024 (lead draft pusher idempotent claim — separate test file),
 *         #025 (cross-process lock for runCampaign),
 *         #026 (claim-then-send-then-commit),
 *         #105 (duplicate recipients in researched.jsonl),
 *         #106 (failed sends don't mark completed).
 */
import { test, expect, describe, mock, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import {
  createCampaign,
  runCampaign,
  getCampaign,
  type CampaignsDeps,
} from "../campaigns";

function tmpRoot(): string {
  return join(tmpdir(), `openclaw-camp-bug-${randomBytes(6).toString("hex")}`);
}

async function rmrf(p: string): Promise<void> {
  try {
    await fs.rm(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

let root: string;
let baseDeps: CampaignsDeps;

beforeEach(async () => {
  root = tmpRoot();
  await fs.mkdir(root, { recursive: true });
  baseDeps = {
    rootDir: root,
    now: () => new Date("2026-05-04T12:00:00.000Z"),
    sleep: async () => {},
    invoke: async () => ({ text: "summary", inputTokens: 1, outputTokens: 1 }),
    personalize: async (t, r) => ({
      subject: t.subject.replace("{{name}}", r.name),
      body: t.body.replace("{{name}}", r.name),
    }),
  };
});
afterEach(async () => {
  await rmrf(root);
});

describe("BUG_AUDIT #105 — duplicate recipients in researched.jsonl are sent once", () => {
  test("repeat email in roster + run yields one send (not two)", async () => {
    let sendCount = 0;
    const send = mock(async (input: { to: string[] }) => {
      sendCount += 1;
      return { ok: true as const, messageId: `msg-${sendCount}` };
    });
    const { slug } = await createCampaign(
      {
        name: "dup-r",
        fromAccount: "me@x.com",
        template: { subject: "Hi {{name}}", body: "Hi {{name}}" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [
            { name: "A", email: "dupe@example.com" },
            // Same email twice in same roster.
            { name: "A2", email: "dupe@example.com" },
          ],
        },
      },
      baseDeps,
    );
    const r = await runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    expect(r.sent).toBe(1);
    expect(r.skipped).toBe(1);
    expect(sendCount).toBe(1);
  });
});

describe("BUG_AUDIT #106 — deriveStatus only counts successful sends", () => {
  test("a campaign with only failed sends is NOT marked completed", async () => {
    const send = mock(async () => ({ ok: false as const, error: "boom" }));
    const { slug } = await createCampaign(
      {
        name: "fail-only",
        fromAccount: "me@x.com",
        template: { subject: "s", body: "b" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [{ name: "A", email: "a@x.com" }],
        },
      },
      baseDeps,
    );
    const r = await runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    expect(r.sent).toBe(0);
    expect(r.failed).toBe(1);
    const detail = await getCampaign(slug, baseDeps);
    expect(detail?.status).not.toBe("completed");
  });

  test("all-success run is marked completed", async () => {
    let i = 0;
    const send = mock(async () => ({
      ok: true as const,
      messageId: `m-${i++}`,
    }));
    const { slug } = await createCampaign(
      {
        name: "all-ok",
        fromAccount: "me@x.com",
        template: { subject: "s", body: "b" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [
            { name: "A", email: "a@x.com" },
            { name: "B", email: "b@x.com" },
          ],
        },
      },
      baseDeps,
    );
    await runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    const detail = await getCampaign(slug, baseDeps);
    expect(detail?.status).toBe("completed");
  });
});

describe("BUG_AUDIT #026 — claim file is written before send and prevents re-send on crash", () => {
  test("a sent-claims.jsonl file appears alongside sent.jsonl after a successful run", async () => {
    let i = 0;
    const send = mock(async () => ({ ok: true as const, messageId: `m-${i++}` }));
    const { slug } = await createCampaign(
      {
        name: "claims",
        fromAccount: "me@x.com",
        template: { subject: "s", body: "b" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [{ name: "A", email: "a@x.com" }],
        },
      },
      baseDeps,
    );
    await runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    const files = await fs.readdir(join(root, slug));
    expect(files).toContain("sent-claims.jsonl");
    expect(files).toContain("sent.jsonl");
    const claims = (await fs.readFile(join(root, slug, "sent-claims.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean);
    expect(claims).toHaveLength(1);
    const parsed = JSON.parse(claims[0]) as { key: string; email: string };
    expect(parsed.email).toBe("a@x.com");
    expect(parsed.key).toBe(`${slug}:a@x.com`);
  });

  test("orphan claim from a prior crashed run is recovered, not re-sent", async () => {
    // Pre-seed a claim file that has no matching sent.jsonl entry.
    const { slug } = await createCampaign(
      {
        name: "orphan",
        fromAccount: "me@x.com",
        template: { subject: "s", body: "b" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [{ name: "A", email: "a@x.com" }],
        },
      },
      baseDeps,
    );
    const claimsPath = join(root, slug, "sent-claims.jsonl");
    await fs.writeFile(
      claimsPath,
      JSON.stringify({
        key: `${slug}:a@x.com`,
        email: "a@x.com",
        claimedAt: "2026-05-04T11:59:00.000Z",
      }) + "\n",
    );

    const send = mock(async () => ({ ok: true as const, messageId: "m-1" }));
    const r = await runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    // The recipient was recovered (recorded as a terminal failure for
    // human reconcile) and was NOT actually sent again.
    expect(send).toHaveBeenCalledTimes(0);
    expect(r.sent).toBe(0);
    // The skipped count includes the orphan — it shows up via
    // alreadySent.
    const detail = await getCampaign(slug, baseDeps);
    const sentRows = detail?.sentEntries ?? [];
    // We expect at least one terminal recovery row.
    expect(sentRows.some((row) => row.error?.includes("recovered orphan claim"))).toBe(true);
  });
});

describe("BUG_AUDIT #025 — cross-process file lock guards the send loop", () => {
  test("a runCampaign call holds an OS lockfile under the campaign dir while sending", async () => {
    let observedLock = false;
    let resolveSend: (v: { ok: true; messageId: string }) => void;
    const sendPromise = new Promise<{ ok: true; messageId: string }>((resolve) => {
      resolveSend = resolve;
    });
    const send = mock(async () => sendPromise);
    const { slug } = await createCampaign(
      {
        name: "lock",
        fromAccount: "me@x.com",
        template: { subject: "s", body: "b" },
        sendMode: { kind: "now" },
        audience: {
          kind: "rosterRows",
          rows: [{ name: "A", email: "a@x.com" }],
        },
      },
      baseDeps,
    );
    const runP = runCampaign(slug, undefined, { ...baseDeps, sendViaOutlook: send });
    // Yield so runCampaign acquires the lock + calls send (which hangs).
    await new Promise((r) => setTimeout(r, 50));
    // sent.jsonl.lock should exist while the send is in flight.
    try {
      await fs.stat(join(root, slug, "sent.jsonl.lock"));
      observedLock = true;
    } catch {
      observedLock = false;
    }
    resolveSend!({ ok: true, messageId: "m-1" });
    await runP;
    expect(observedLock).toBe(true);
    // Lock cleaned up after run.
    let stillExists = false;
    try {
      await fs.stat(join(root, slug, "sent.jsonl.lock"));
      stillExists = true;
    } catch {
      stillExists = false;
    }
    expect(stillExists).toBe(false);
  });
});
