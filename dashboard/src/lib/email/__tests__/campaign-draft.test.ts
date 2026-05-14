import { describe, test, expect } from "bun:test";
import {
  buildCampaignPrompt,
  draftCampaignEmail,
  type QwenInvoke,
  type CompanyContext,
} from "@/lib/email/campaign-draft";

const SAMPLE_TEMPLATE = `Hi <first name>,

I'm Sam, building Foo (YC P26).
Reaching out because <insert vertical / role>. (e.g., <2-3 examples>)

Thanks,
Sam`;

const SAMPLE_ROW = {
  name: "Jane Doe",
  email: "jane@acme.com",
  profile_url: "",
  extra: { company: "Acme Robotics" },
};

const SAMPLE_COMPANY: CompanyContext = {
  domain: "acme.com",
  hunter: {
    organization: "Acme Robotics",
    industry: "Industrial Automation",
    headcount: "51-200",
    companyType: "private",
    country: "US",
  },
  websiteText: "Acme Robotics builds factory-floor robots for car plants.",
  pagesFetched: ["https://acme.com/"],
};

describe("buildCampaignPrompt", () => {
  test("includes template, csv row, and company context (hunter + website)", () => {
    const p = buildCampaignPrompt({
      template: SAMPLE_TEMPLATE,
      csvRow: SAMPLE_ROW,
      companyContext: SAMPLE_COMPANY,
    });
    expect(p.system).toMatch(/personalized cold outbound/i);
    expect(p.user).toContain("TEMPLATE:");
    expect(p.user).toContain(SAMPLE_TEMPLATE);
    // BUG_AUDIT #109: CSV_ROW is now fenced as untrusted data; the
    // header changed to "CSV_ROW (untrusted recipient-supplied data..."
    expect(p.user).toContain("CSV_ROW (untrusted");
    expect(p.user).toContain("Jane Doe");
    expect(p.user).toContain("COMPANY_CONTEXT:");
    expect(p.user).toContain("acme.com");
    expect(p.user).toContain("Industrial Automation");
    expect(p.user).toContain("factory-floor robots");
  });

  test("omits hunter block when hunter is null", () => {
    const p = buildCampaignPrompt({
      template: "T",
      csvRow: SAMPLE_ROW,
      companyContext: { ...SAMPLE_COMPANY, hunter: null },
    });
    expect(p.user).not.toContain("Industrial Automation");
    expect(p.user).toContain("acme.com"); // domain still rendered
  });

  test("renders sentinel when websiteText is empty", () => {
    const p = buildCampaignPrompt({
      template: "T",
      csvRow: SAMPLE_ROW,
      companyContext: { ...SAMPLE_COMPANY, websiteText: "", pagesFetched: [] },
    });
    expect(p.user).toContain("(no website content)");
  });

  test("clamps total prompt size sensibly", () => {
    const big = "x".repeat(20_000);
    const p = buildCampaignPrompt({
      template: "T",
      csvRow: SAMPLE_ROW,
      companyContext: { ...SAMPLE_COMPANY, websiteText: big },
    });
    expect(p.user.length).toBeLessThan(15_000);
  });
});

describe("draftCampaignEmail", () => {
  test("returns the body trimmed and reports the model id", async () => {
    const fake: QwenInvoke = async ({ system, user }) => {
      expect(system).toMatch(/cold outbound/i);
      expect(user).toContain(SAMPLE_TEMPLATE);
      expect(user).toContain("acme.com");
      return { text: "  Hi Jane, ...  " };
    };
    const r = await draftCampaignEmail(
      { template: SAMPLE_TEMPLATE, csvRow: SAMPLE_ROW, companyContext: SAMPLE_COMPANY },
      { invoke: fake, modelId: "qwen-test" },
    );
    expect(r.body).toBe("Hi Jane, ...");
    expect(r.modelId).toBe("qwen-test");
  });

  test("throws when the model returns empty text", async () => {
    const fake: QwenInvoke = async () => ({ text: "" });
    await expect(
      draftCampaignEmail(
        { template: "T", csvRow: SAMPLE_ROW, companyContext: SAMPLE_COMPANY },
        { invoke: fake, modelId: "qwen-test" },
      ),
    ).rejects.toThrow(/empty/i);
  });

  test("throws when the body still contains <...> placeholders", async () => {
    const fake: QwenInvoke = async () => ({ text: "Hi <firstName>, …" });
    await expect(
      draftCampaignEmail(
        { template: "Hi <firstName>, check this out", csvRow: SAMPLE_ROW, companyContext: SAMPLE_COMPANY },
        { invoke: fake, modelId: "qwen-test" },
      ),
    ).rejects.toThrow(/unfilled_placeholder/);
  });
});
