import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withFileLock, atomicWrite } from "@/lib/file-lock";

export const TARGETS_HEADER = ["name", "profile_url", "email", "first_message"] as const;

export interface TargetRow {
  name: string;
  profile_url: string;
  email: string;
  first_message: string;
  extra: Record<string, string>;
}

export interface ReadTargetsResult {
  slug: string;
  dir: string;
  file: string;
  headers: string[];
  rows: TargetRow[];
  count: number;
  withProfileUrl: number;
  withEmail: number;
}

export function campaignDir(slug: string): string {
  // Read process.env.CAMPAIGNS_DIR at call time so tests can override it
  // before each run by setting process.env.CAMPAIGNS_DIR (same pattern used
  // by settings.ts and queue.ts for process.env.HOME).
  const dir = process.env.CAMPAIGNS_DIR ?? env.CAMPAIGNS_DIR;
  return join(/* turbopackIgnore: true */ dir, slug);
}

export function targetsFile(slug: string): string {
  return join(/* turbopackIgnore: true */ campaignDir(slug), "targets.csv");
}

// C#11: bound CSV inputs so a hostile/giant upload can't drag the
// dashboard down or corrupt the roster. Limits are deliberately
// generous for legitimate user files (LinkedIn export, etc.) but stop
// runaway inputs.
export const MAX_TARGETS_CSV_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_TARGETS_CSV_ROWS = 50_000;

export class TargetsCsvParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetsCsvParseError";
  }
}

export function parseTargetsCsv(text: string): { headers: string[]; rows: TargetRow[] } {
  // C#11: hard byte cap.
  if (typeof text !== "string") {
    throw new TargetsCsvParseError("CSV input is not a string");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TARGETS_CSV_BYTES) {
    throw new TargetsCsvParseError(
      `CSV exceeds ${MAX_TARGETS_CSV_BYTES} bytes — refusing to parse`,
    );
  }
  // Strip UTF-8 BOM from the start so the first header isn't "﻿profile_url".
  // (Excel/Google Sheets exports are a common source of BOM prefixes.)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = splitCsvLines(text);
  if (lines.length === 0) return { headers: [...TARGETS_HEADER], rows: [] };
  // D-84: strip per-line BOM defense for CSVs that may have been concatenated
  // (each segment can carry its own BOM at the start of its first line).
  const stripBom = (s: string) => (s.length > 0 && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  const headers = parseCsvRow(stripBom(lines[0])).map((h) => h.trim().replace(/^﻿/, ""));
  const rows: TargetRow[] = [];
  // C#11: hard row cap (excluding header).
  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_TARGETS_CSV_ROWS) {
    throw new TargetsCsvParseError(
      `CSV has ${dataLines.length} rows; max allowed is ${MAX_TARGETS_CSV_ROWS}`,
    );
  }
  for (let i = 0; i < dataLines.length; i += 1) {
    const line = stripBom(dataLines[i]);
    if (!line.trim()) continue;
    const fields = parseCsvRow(line);
    const row = rowFromFields(headers, fields);
    rows.push(row);
  }
  return { headers, rows };
}

function rowFromFields(headers: string[], fields: string[]): TargetRow {
  const known = new Set<string>(TARGETS_HEADER);
  const extra: Record<string, string> = {};
  let name = "";
  let profile_url = "";
  let email = "";
  let first_message = "";
  for (let i = 0; i < headers.length; i += 1) {
    const key = headers[i];
    const val = (fields[i] ?? "").trim();
    if (key === "name") name = val;
    else if (key === "profile_url") profile_url = val;
    else if (key === "email") email = val;
    else if (key === "first_message") first_message = val;
    else if (!known.has(key) && key) extra[key] = val;
  }
  return { name, profile_url, email, first_message, extra };
}

export function serializeTargetsCsv(headers: string[], rows: TargetRow[]): string {
  const out: string[] = [];
  out.push(headers.map(csvEscape).join(","));
  for (const r of rows) {
    const cells = headers.map((h) => {
      if (h === "name") return r.name;
      if (h === "profile_url") return r.profile_url;
      if (h === "email") return r.email;
      if (h === "first_message") return r.first_message;
      return r.extra[h] ?? "";
    });
    out.push(cells.map(csvEscape).join(","));
  }
  return out.join("\n") + "\n";
}

export async function readTargets(slug: string): Promise<ReadTargetsResult> {
  const dir = campaignDir(slug);
  const file = targetsFile(slug);
  // Lock so we never read a partial mid-write. Any concurrent writeTargets
  // / mutateTargets call serializes against this read.
  const text = await withFileLock(file, async () => {
    try {
      return await fs.readFile(/* turbopackIgnore: true */ file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw err;
    }
  });
  const { headers, rows } = parseTargetsCsv(text);
  return {
    slug,
    dir,
    file,
    headers,
    rows,
    count: rows.length,
    withProfileUrl: rows.filter((r) => r.profile_url.trim()).length,
    withEmail: rows.filter((r) => r.email.trim()).length,
  };
}

/**
 * Write `targets.csv` atomically (temp file + rename). Caller is responsible
 * for serializing concurrent read-modify-write cycles via `mutateTargets`.
 */
export async function writeTargets(
  slug: string,
  headers: string[],
  rows: TargetRow[],
): Promise<void> {
  const file = targetsFile(slug);
  const merged = mergeHeaders(headers, rows);
  await withFileLock(file, () => atomicWrite(file, serializeTargetsCsv(merged, rows)));
}

/**
 * Read-modify-write helper that holds the per-file lock for the entire
 * cycle. Use this whenever the new content depends on the existing file
 * (status updates, append, dedupe). Avoids the race where two readers see
 * the same baseline and the slower writer overwrites the faster one.
 */
export async function mutateTargets(
  slug: string,
  fn: (current: ReadTargetsResult) => Promise<{ headers: string[]; rows: TargetRow[] } | null> | { headers: string[]; rows: TargetRow[] } | null,
): Promise<void> {
  const file = targetsFile(slug);
  await withFileLock(file, async () => {
    let text = "";
    try {
      text = await fs.readFile(/* turbopackIgnore: true */ file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const parsed = parseTargetsCsv(text);
    const current: ReadTargetsResult = {
      slug,
      dir: campaignDir(slug),
      file,
      headers: parsed.headers,
      rows: parsed.rows,
      count: parsed.rows.length,
      withProfileUrl: parsed.rows.filter((r) => r.profile_url.trim()).length,
      withEmail: parsed.rows.filter((r) => r.email.trim()).length,
    };
    const next = await fn(current);
    if (!next) return;
    const merged = mergeHeaders(next.headers, next.rows);
    await atomicWrite(file, serializeTargetsCsv(merged, next.rows));
  });
}

function mergeHeaders(headers: string[], rows: TargetRow[]): string[] {
  const out = headers.length ? [...headers] : [...TARGETS_HEADER];
  const seen = new Set(out);
  for (const r of rows) {
    for (const k of Object.keys(r.extra)) {
      if (!seen.has(k)) {
        out.push(k);
        seen.add(k);
      }
    }
  }
  return out;
}

function splitCsvLines(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if ((ch === "\n" || ch === "\r") && !inQuote) {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  // C#11: reject malformed quoted rows where the quote was never closed
  // (would otherwise absorb the rest of the file into a single row).
  if (inQuote) {
    throw new TargetsCsvParseError(
      "CSV has an unterminated quoted field (missing closing \")",
    );
  }
  if (cur.length) out.push(cur);
  return out;
}

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  // C#11 (rescue follow-up): strict quote-placement. RFC-4180-ish
  // enforcement: a `"` may only OPEN a field at field start (cur empty
  // and not currently in a quote), and after a closing `"` we must
  // see either a comma, end of line, or another `"` (escape). Any
  // other character right after a closing quote — e.g. `"foo"bar` or
  // `abc"def"` — is malformed.
  let justClosedQuote = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuote = false;
          justClosedQuote = true;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      if (cur.length > 0) {
        throw new TargetsCsvParseError(
          "CSV has a stray opening quote inside a field",
        );
      }
      inQuote = true;
      justClosedQuote = false;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
      justClosedQuote = false;
    } else {
      if (justClosedQuote) {
        throw new TargetsCsvParseError(
          "CSV has trailing content after a closing quote",
        );
      }
      cur += ch;
    }
  }
  // C#11: per-row malformed-quote guard.
  if (inQuote) {
    throw new TargetsCsvParseError(
      "CSV row has an unterminated quoted field",
    );
  }
  out.push(cur);
  return out;
}

function csvEscape(v: string): string {
  if (v == null) return "";
  const s = String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
