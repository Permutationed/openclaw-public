import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeCampaignTargetsCsv } from "@/lib/pacer/sources/email-campaign";

describe("writeCampaignTargetsCsv", () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "campaign-import-"));
    process.env.HOME = home;
    process.env.CAMPAIGNS_DIR = join(home, "campaigns");
  });

  test("writes the CSV under CAMPAIGNS_DIR/<slug>/targets.csv", async () => {
    const csv = "name,profile_url,email,first_message\nA,,a@x.com,hi\n";
    await writeCampaignTargetsCsv("acme", csv);
    const out = await fsp.readFile(
      join(process.env.CAMPAIGNS_DIR!, "acme", "targets.csv"),
      "utf8",
    );
    expect(out).toContain("a@x.com");
  });

  test("preserves extra headers like company", async () => {
    const csv = "name,email,company,profile_url,first_message\nA,a@x.com,Acme,,hi\n";
    await writeCampaignTargetsCsv("acme", csv);
    const out = await fsp.readFile(
      join(process.env.CAMPAIGNS_DIR!, "acme", "targets.csv"),
      "utf8",
    );
    expect(out).toContain("company");
    expect(out).toContain("Acme");
  });
});
