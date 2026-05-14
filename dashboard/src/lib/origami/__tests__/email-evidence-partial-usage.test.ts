import { describe, test, expect } from "vitest";
import { gatherProviderEvidence } from "../email-evidence";

/**
 * BUG_AUDIT #078: successful providers' usage must be recorded even when
 * other providers fail.
 */
describe("origami partial-provider usage (BUG_AUDIT #078)", () => {
  test("records successful providers' usage even when others fail", async () => {
    const usage: Array<{ provider: string; cost: number }> = [];

    await gatherProviderEvidence({
      providers: [
        {
          name: "A",
          call: async () => ({ ok: true, costUsd: 0.01 }),
        },
        {
          name: "B",
          call: async () => { throw new Error("provider B 500"); },
        },
      ],
      recordUsage: (p, cost) => usage.push({ provider: p, cost }),
    });

    expect(usage).toContainEqual({ provider: "A", cost: 0.01 });
    // Provider B failed — its usage must not be recorded.
    expect(usage.find((u) => u.provider === "B")).toBeUndefined();
  });
});
