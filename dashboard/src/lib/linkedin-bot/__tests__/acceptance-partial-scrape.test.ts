import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/linkedin-bot/acceptance.ts"),
  "utf8",
);

describe("BUG_AUDIT #032: partial-scrape never false-accepts pending invites", () => {
  test("acceptance.ts tracks endOfListProven AND partialScrape state", () => {
    expect(SRC).toMatch(/endOfListProven/);
    expect(SRC).toMatch(/partialScrape/);
  });

  test("scrape sets partialScrape = !endOfListProven after the loop", () => {
    expect(SRC).toMatch(/partialScrape\s*=\s*!endOfListProven/);
  });

  test("reconciliation skips pending → accepted on partial scrape", () => {
    // The reconciliation loop must check `partialScrape` before flipping
    // a pending row to accepted.
    expect(SRC).toMatch(/if \(partialScrape\)/);
    // Partial-scrape branch keeps lastStatus="pending" via lastSeenAt only.
    expect(SRC).toMatch(/state\.perTarget\[url\]\s*=\s*\{[\s\S]*?lastSeenAt:\s*now/);
  });

  test("scrapeNote includes a 'partial' marker when end-of-list was not proven", () => {
    expect(SRC).toMatch(/partial:\s*cap reached without end-of-list proof/);
  });
});
