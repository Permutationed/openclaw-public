import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  runEmailCampaignResearch,
  type CampaignDeps,
} from "@/lib/pacer/sources/email-campaign";
import type { CompanyContext } from "@/lib/email/campaign-draft";

async function setupCampaign(slug: string, csvBody: string): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "campaign-loop-"));
  process.env.HOME = home;
  process.env.CAMPAIGNS_DIR = join(home, "campaigns");
  const dir = join(home, "campaigns", slug);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(join(dir, "targets.csv"), csvBody, "utf8");
  const pacerDir = join(home, ".openclaw", "dashboard", "channels", "email");
  await fsp.mkdir(pacerDir, { recursive: true });
  await fsp.writeFile(
    join(pacerDir, "pacer.json"),
    JSON.stringify({
      enabled: false,
      burstTotal: 3,
      burstWindowMinutes: 30,
      source: { kind: "email-campaign", slug, template: "Hi <first name>" },
    }),
    "utf8",
  );
  return dir;
}

function ctx(domain: string, websiteText = "Some company text", hunter: CompanyContext["hunter"] = null): CompanyContext {
  return {
    domain,
    hunter,
    websiteText,
    pagesFetched: websiteText ? [`https://${domain}/`] : [],
  };
}

function fakeDeps(overrides: Partial<CampaignDeps> = {}): CampaignDeps {
  return {
    enrichCompany: overrides.enrichCompany ?? (async (row) => ctx(row.email.split("@")[1] ?? "x.com")),
    draft: overrides.draft ?? (async () => ({
      body: "Hi, lovely to connect.",
      modelId: "qwen-test",
    })),
  };
}

describe("runEmailCampaignResearch (v1.5 — no LinkedIn)", () => {
  beforeEach(() => {
    delete process.env.CAMPAIGNS_DIR;
  });

  test("personalizes a row, writes generated_body, and enqueues", async () => {
    const dir = await setupCampaign(
      "happy",
      "name,email,profile_url,first_message\nJane,jane@acme.com,,\n",
    );
    const r = await runEmailCampaignResearch({ slug: "happy" }, fakeDeps());
    expect(r.attempted).toBe(1);
    expect(r.succeeded).toBe(1);
    expect(r.enqueued).toBe(1);
    expect(r.stoppedReason).toBe("completed");
    const csv = await fsp.readFile(join(dir, "targets.csv"), "utf8");
    expect(csv).toMatch(/Hi, lovely to connect\./);
    expect(csv).toMatch(/researched_at/);
  });

  test("skips already-personalized rows on a second run", async () => {
    await setupCampaign(
      "skip",
      "name,email,profile_url,first_message,generated_body,researched_at,research_error\n" +
        "Jane,jane@acme.com,,,Hi Jane.,2026-05-04T00:00:00Z,\n",
    );
    let drafted = 0;
    const deps = fakeDeps({
      draft: async () => {
        drafted += 1;
        return { body: "Should not run", modelId: "qwen-test" };
      },
    });
    const r = await runEmailCampaignResearch({ slug: "skip" }, deps);
    expect(r.attempted).toBe(0);
    expect(drafted).toBe(0);
  });

  test("succeeds when enrichCompany returns empty website (Qwen prior knowledge fallback)", async () => {
    await setupCampaign(
      "thin",
      "name,email,profile_url,first_message\nJane,jane@acme.com,,\n",
    );
    const deps = fakeDeps({
      enrichCompany: async (row) => ctx(row.email.split("@")[1]!, ""),
    });
    const r = await runEmailCampaignResearch({ slug: "thin" }, deps);
    expect(r.succeeded).toBe(1);
  });

  test("records research_error and continues when enrichCompany throws", async () => {
    await setupCampaign(
      "errs",
      "name,email,profile_url,first_message\nA,a@x.com,,\nB,b@y.com,,\n",
    );
    const deps = fakeDeps({
      enrichCompany: async (row) => {
        if (row.email === "a@x.com") throw new Error("boom");
        return ctx("y.com");
      },
    });
    const r = await runEmailCampaignResearch({ slug: "errs" }, deps);
    expect(r.attempted).toBe(2);
    expect(r.failed).toBe(1);
    expect(r.succeeded).toBe(1);
    expect(r.enqueued).toBe(1);
  });

  test("respects the per-run cap", async () => {
    const csv =
      "name,email,profile_url,first_message\n" +
      Array.from({ length: 5 })
        .map((_, i) => `P${i},p${i}@x.com,,`)
        .join("\n") +
      "\n";
    await setupCampaign("cap", csv);
    const r = await runEmailCampaignResearch({ slug: "cap", cap: 2 }, fakeDeps());
    expect(r.attempted).toBe(2);
    expect(r.stoppedReason).toBe("cap_reached");
  });

  test("stops on consecutive draft errors hitting error budget", async () => {
    const csv =
      "name,email,profile_url,first_message\n" +
      Array.from({ length: 10 })
        .map((_, i) => `P${i},p${i}@x.com,,`)
        .join("\n") +
      "\n";
    await setupCampaign("budget", csv);
    const deps = fakeDeps({
      draft: async () => {
        throw new Error("boom");
      },
    });
    const r = await runEmailCampaignResearch({ slug: "budget", errorBudget: 3 }, deps);
    expect(r.stoppedReason).toBe("error_budget");
    expect(r.failed).toBe(3);
  });

  test("skips a row with no email", async () => {
    await setupCampaign(
      "noemail",
      "name,email,profile_url,first_message\nJane,,,\n",
    );
    const r = await runEmailCampaignResearch({ slug: "noemail" }, fakeDeps());
    expect(r.attempted).toBe(0);
  });
});
