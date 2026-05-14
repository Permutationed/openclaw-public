import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLeadsDb } from "../db";
import { enrichDomain, parseHunterResponse } from "../hunter";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leads-hunter-"));
  dbPath = join(dir, "leads.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("parseHunterResponse", () => {
  it("extracts name + industry + size", () => {
    const r = parseHunterResponse({
      data: {
        organization: "Acme Bio",
        industry: "Biotechnology",
        company_type: "Privately Held",
        headcount: "51-200",
        country: "US",
      },
    });
    expect(r?.organization).toBe("Acme Bio");
    expect(r?.industry).toBe("Biotechnology");
    expect(r?.headcount).toBe("51-200");
  });
  it("returns null for empty response", () => {
    expect(parseHunterResponse({ data: {} })).toBeNull();
    expect(parseHunterResponse(null as any)).toBeNull();
  });
});

describe("enrichDomain", () => {
  it("returns cached payload on second call within 7 days", async () => {
    const db = openLeadsDb(dbPath);
    db.setHunterCache("example.com", { organization: "Cached Co", industry: "biotech" });
    const fetcher = vi.fn();
    const r = await enrichDomain(db, "example.com", { apiKey: "x", fetcher });
    expect(r?.organization).toBe("Cached Co");
    expect(fetcher).not.toHaveBeenCalled();
    db.close();
  });
  it("fetches when no cache", async () => {
    const db = openLeadsDb(dbPath);
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { organization: "Fresh Co", industry: "Pharma", headcount: "1-10", country: "US" } }),
    });
    const r = await enrichDomain(db, "fresh.com", { apiKey: "test", fetcher });
    expect(r?.organization).toBe("Fresh Co");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(db.getHunterCache("fresh.com")).not.toBeNull();
    db.close();
  });
  it("returns null and skips fetch when no apiKey", async () => {
    const db = openLeadsDb(dbPath);
    const fetcher = vi.fn();
    const r = await enrichDomain(db, "example.com", { apiKey: undefined, fetcher });
    expect(r).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    db.close();
  });

  it("after a 429, suppresses retries within the negative-cache window", async () => {
    // Negative-cache 4xx/5xx so we don't pound the API during outages.
    const db = openLeadsDb(dbPath);
    const fetcher = vi.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({}),
    });
    const r1 = await enrichDomain(db, "rate.com", { apiKey: "x", fetcher });
    expect(r1).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    // Second call: must NOT touch the network — negative cache hit.
    const r2 = await enrichDomain(db, "rate.com", { apiKey: "x", fetcher });
    expect(r2).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    db.close();
  });

  it("a network exception also persists a negative cache marker", async () => {
    const db = openLeadsDb(dbPath);
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("boom"));
    const r = await enrichDomain(db, "down.com", { apiKey: "x", fetcher });
    expect(r).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    // Second call → cache hit, no fetch.
    const r2 = await enrichDomain(db, "down.com", { apiKey: "x", fetcher });
    expect(r2).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    db.close();
  });
});
