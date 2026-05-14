import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("api/channels/email/source/refresh email-campaign support", () => {
  const SRC = readFileSync(
    join(process.cwd(), "src/app/api/channels/[channel]/source/refresh/route.ts"),
    "utf8",
  );

  test("delegates the email campaign source to research", () => {
    expect(SRC).toMatch(/runEmailCampaignResearch/);
    expect(SRC).toMatch(/channel === "email" && cfg\.source\.kind === "email-campaign"/);
    expect(SRC).toMatch(/source:\s*"email-campaign"/);
  });

  test("accepts the workflow slug body with active-source fallback", () => {
    // BUG_AUDIT #070 hardened the slug handling: default to the active
    // source's slug, but validate any caller-supplied slug through
    // assertSafeSlug before using it.
    expect(SRC).toMatch(/let slug:\s*string\s*=\s*cfg\.source\.slug/);
    expect(SRC).toMatch(/assertSafeSlug\(body\.slug\)/);
    expect(SRC).toMatch(/cap,/);
    expect(SRC).toMatch(/errorBudget,/);
  });

  test("returns the CLI workflow counter aliases", () => {
    expect(SRC).toMatch(/researched:\s*r\.succeeded/);
    expect(SRC).toMatch(/errors:\s*r\.failed/);
  });
});
