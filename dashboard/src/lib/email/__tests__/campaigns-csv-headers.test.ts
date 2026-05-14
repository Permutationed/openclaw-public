import { describe, expect, test } from "bun:test";
import { parseRosterCsv } from "../campaigns";

describe("parseRosterCsv — case-insensitive headers", () => {
  test("matches Title-Case headers (Email, Name, Company)", () => {
    const csv = "Email,Name,Company\nowner@astraea.example,Josh,Astraea";
    const rows = parseRosterCsv(csv);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ email: "owner@astraea.example" });
  });
  test("matches whitespace-padded headers", () => {
    const csv = "  email , NAME ,  Company\nx@y,Z,W";
    expect(parseRosterCsv(csv)).toHaveLength(1);
  });
});
