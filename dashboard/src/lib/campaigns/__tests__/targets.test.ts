import { test, expect, describe } from "bun:test";
import {
  parseTargetsCsv,
  serializeTargetsCsv,
  TargetsCsvParseError,
  MAX_TARGETS_CSV_BYTES,
  MAX_TARGETS_CSV_ROWS,
} from "../targets";

describe("parseTargetsCsv", () => {
  test("strips UTF-8 BOM from first header (BUG #32)", () => {
    const text = "﻿profile_url,name\nhttps://linkedin.com/in/x,Jane\n";
    const { headers, rows } = parseTargetsCsv(text);
    expect(headers[0]).toBe("profile_url");
    expect(rows).toHaveLength(1);
    expect(rows[0].profile_url).toBe("https://linkedin.com/in/x");
    expect(rows[0].name).toBe("Jane");
  });

  test("BOM-only file returns no rows", () => {
    const text = "﻿";
    const { rows } = parseTargetsCsv(text);
    expect(rows).toHaveLength(0);
  });

  test("handles quoted commas in values", () => {
    const text = `profile_url,name\nhttps://linkedin.com/in/x,"Doe, John"\n`;
    const { rows } = parseTargetsCsv(text);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("Doe, John");
  });

  test("preserves extra columns as `extra`", () => {
    const text = `name,profile_url,company\nAlice,https://linkedin.com/in/a,Acme\n`;
    const { rows } = parseTargetsCsv(text);
    expect(rows[0].extra.company).toBe("Acme");
    expect(rows[0].name).toBe("Alice");
  });

  test("CRLF line endings", () => {
    const text = "profile_url\r\nhttps://linkedin.com/in/x\r\nhttps://linkedin.com/in/y\r\n";
    const { rows } = parseTargetsCsv(text);
    expect(rows).toHaveLength(2);
  });

  test("escaped quotes", () => {
    const text = `profile_url,name\nhttps://x,"He said ""hi"""\n`;
    const { rows } = parseTargetsCsv(text);
    expect(rows[0].name).toBe(`He said "hi"`);
  });

  test("C#11: unterminated quoted field at EOF rejects with TargetsCsvParseError", () => {
    const text = `profile_url,name\nhttps://x,"Unclosed value\nhttps://y,Other\n`;
    expect(() => parseTargetsCsv(text)).toThrow(TargetsCsvParseError);
  });

  test("C#11: unterminated quote inside a single CSV row throws", () => {
    // The line splitter doesn't break on the unmatched quote (no newline
    // inside a quote) so we exercise the per-row check too.
    const text = `profile_url\n"unterminated\n`;
    expect(() => parseTargetsCsv(text)).toThrow(TargetsCsvParseError);
  });

  test("C#11: file larger than MAX_TARGETS_CSV_BYTES is rejected", () => {
    // Build a payload just over the limit; its bytes are equal to its
    // ASCII chars so we can size precisely.
    const text = "name\n" + "x".repeat(MAX_TARGETS_CSV_BYTES + 1);
    expect(() => parseTargetsCsv(text)).toThrow(TargetsCsvParseError);
  });

  test("C#11: row count above MAX_TARGETS_CSV_ROWS is rejected", () => {
    const lines = ["name"];
    for (let i = 0; i < MAX_TARGETS_CSV_ROWS + 1; i += 1) lines.push(`row${i}`);
    const text = lines.join("\n");
    expect(() => parseTargetsCsv(text)).toThrow(TargetsCsvParseError);
  });
});

describe("serializeTargetsCsv", () => {
  test("round-trips through parse", () => {
    const headers = ["name", "profile_url", "email", "first_message"];
    const rows = [
      { name: "Jane", profile_url: "https://x", email: "", first_message: "", extra: {} },
      { name: "John, Esq.", profile_url: "https://y", email: "j@x.com", first_message: "", extra: {} },
    ];
    const text = serializeTargetsCsv(headers, rows);
    const round = parseTargetsCsv(text);
    expect(round.rows).toHaveLength(2);
    expect(round.rows[1].name).toBe("John, Esq.");
  });

  test("escapes commas + quotes in values", () => {
    const headers = ["profile_url", "note"];
    const rows = [
      { name: "", profile_url: "https://x", email: "", first_message: "", extra: { note: 'has "quote"' } },
    ];
    const text = serializeTargetsCsv(headers, rows);
    expect(text).toContain(`"has ""quote"""`);
  });
});
