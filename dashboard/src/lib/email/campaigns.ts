/**
 * Email campaigns — file-store backed.
 *
 * This module is the persistence + orchestration layer for the new email
 * page's "Campaigns" surface. It is INTENTIONALLY DISTINCT from the
 * pre-existing `@/lib/campaigns/` (LinkedIn-oriented) and
 * `@/lib/pacer/sources/email-campaign.ts` (pacer integration) — those
 * have different shapes and ownership; this module is the one wired into
 * the new email page only.
 *
 * Storage layout per campaign:
 *   ~/.openclaw/dashboard/email/campaigns/<slug>/
 *     config.json          — { slug, name, createdAt, status, sendMode, fromAccount, template, aiSummary? }
 *     roster.csv           — uploaded recipients (name, email, company, ...extras)
 *     researched.jsonl     — per-recipient personalized drafts
 *     sent.jsonl           — outbound log (one row per send attempt)
 *     replies.jsonl        — incoming matches
 *     pending-runs.json    — written when a run is scheduled (read by Task 9 scheduler)
 *     .ai-summary.json     — 24h-cached AI description
 *
 * All public functions accept an optional `CampaignsDeps` for testability:
 * tests inject `rootDir`, `now`, `sendViaOutlook`, `personalize`, `invoke`,
 * and `sleep` to keep them hermetic + fast.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { atomicWrite, atomicWriteJson, appendJsonlLine, withFileLock, withOsFileLock } from "@/lib/file-lock";
import {
  claimRecipient,
  commitJournalEntry,
  loadClaimedKeys,
} from "./send-claim";
import {
  sendViaOutlook as realSendViaOutlook,
  type OutlookEmailInput,
  type OutlookEmailSendResult,
} from "@/lib/channels/email";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SendMode =
  | { kind: "now" }
  | { kind: "scheduled"; at: string };

export interface CampaignTemplate {
  subject: string;
  body: string;
}

export interface CampaignConfig {
  slug: string;
  name: string;
  createdAt: string;
  /** User-overridable; rest of the lifecycle is derived. */
  status: "active" | "paused";
  sendMode: SendMode;
  fromAccount: string;
  template: CampaignTemplate;
  /** Optional cached AI description; primary cache is `.ai-summary.json`. */
  aiSummary?: string;
}

export interface RosterRow {
  name: string;
  email: string;
  company?: string;
  /** Arbitrary additional CSV columns preserved verbatim. */
  extras: Record<string, string>;
}

export interface ResearchedRow {
  email: string;
  name: string;
  subject: string;
  body: string;
  generatedAt: string;
  modelId?: string;
}

export interface SentRow {
  email: string;
  name: string;
  subject: string;
  outlookMessageId?: string;
  sentAt: string;
  fromAccount: string;
  ok: boolean;
  error?: string;
}

export interface ReplyRow {
  email: string;
  threadId: string;
  receivedAt: string;
  subject: string;
  matchedBy: "header" | "subject+email";
}

export type CampaignStatus =
  | "active"
  | "scheduled"
  | "completed"
  | "paused";

export interface CampaignSummary {
  slug: string;
  name: string;
  status: CampaignStatus;
  createdAt: string;
  lastActivityAt: string;
  fromAccount: string;
  sent: number;
  replied: number;
  replyRatePct: number;
  aiDescription: string;
}

export interface CampaignDetail extends CampaignSummary {
  template: CampaignTemplate;
  sendMode: SendMode;
  roster: RosterRow[];
  researched: ResearchedRow[];
  sentEntries: SentRow[];
  replies: ReplyRow[];
  /** Convenience aliases consumers often want under simpler keys. */
  sent: number;
  // `sent` already shadowed from CampaignSummary; the full entries list is `sentEntries`.
}

export interface NewCampaignInput {
  name: string;
  fromAccount: string;
  template: CampaignTemplate;
  audience:
    | { kind: "csv"; csvText: string }
    | {
        kind: "rosterRows";
        rows: Array<{ name: string; email: string; company?: string } & Record<string, string>>;
      };
  sendMode: SendMode;
}

// ---------------------------------------------------------------------------
// Deps shape
// ---------------------------------------------------------------------------

export interface BedrockInvokeArgs {
  modelId: string;
  prompt: string;
  maxTokens?: number;
}
export interface BedrockInvokeResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}
export type BedrockInvoke = (args: BedrockInvokeArgs) => Promise<BedrockInvokeResult>;

export interface CampaignsDeps {
  /** Override `~/.openclaw/dashboard/email/campaigns` root. */
  rootDir?: string;
  /** Inject a clock for deterministic tests. */
  now?: () => Date;
  /** Inject the Outlook AppleScript send for runCampaign. */
  sendViaOutlook?: (input: OutlookEmailInput) => Promise<OutlookEmailSendResult>;
  /**
   * Per-recipient personalization. Defaults to `{{name}}`/`{{company}}`/`{{email}}`
   * substitution over the template subject + body.
   */
  personalize?: (
    template: CampaignTemplate,
    row: RosterRow,
  ) => Promise<{ subject: string; body: string }>;
  /** Bedrock invoker for aiDescription. */
  invoke?: BedrockInvoke;
  /** Inter-send pacer; tests inject `async () => {}` to skip the 1s sleep. */
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/** Resolve the campaigns root, honoring deps override > env var > default. */
function rootDir(deps?: CampaignsDeps): string {
  if (deps?.rootDir) return deps.rootDir;
  const fromEnv = process.env.OPENCLAW_EMAIL_CAMPAIGNS_DIR;
  if (fromEnv) return fromEnv;
  return join(env.HOME, ".openclaw", "dashboard", "email", "campaigns");
}

/**
 * B-3: validate a slug supplied by an HTTP route param before joining
 * it against the campaigns root. `path.join` normalises `..`/`/`/`\`
 * segments, so an attacker-supplied slug like `../../leads` could escape
 * the root and let `fs.rm`/`fs.readFile` operate on arbitrary paths.
 *
 * Mirrors the character set produced by `slugifyName` (lowercase ASCII
 * alphanumerics + hyphen). Throws on anything outside that grammar so
 * the caller surfaces a 400 rather than silently traversing.
 */
export function assertSafeSlug(slug: string): void {
  if (typeof slug !== "string" || !slug) {
    throw new Error("slug required");
  }
  if (slug.length > 128) {
    throw new Error("slug too long");
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("slug contains illegal characters");
  }
  // Defense in depth: explicit bans even though the regex already
  // rejects them. Makes the intent obvious to future readers.
  if (slug.includes("..") || slug.includes("/") || slug.includes("\\")) {
    throw new Error("slug must not contain path separators");
  }
}

/** Non-throwing variant for filtering disk listings. */
function isSafeSlug(slug: string): boolean {
  try {
    assertSafeSlug(slug);
    return true;
  } catch {
    return false;
  }
}

export function campaignDir(slug: string, deps?: CampaignsDeps): string {
  assertSafeSlug(slug);
  return join(rootDir(deps), slug);
}

function configPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "config.json");
}
function rosterPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "roster.csv");
}
function researchedPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "researched.jsonl");
}
function sentPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "sent.jsonl");
}
function repliesPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "replies.jsonl");
}
function pendingRunsPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "pending-runs.json");
}
function aiSummaryCachePath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), ".ai-summary.json");
}
/** BUG_AUDIT #026 (P1): durable claim log written BEFORE the external send. */
function sentClaimsPath(slug: string, deps?: CampaignsDeps): string {
  return join(campaignDir(slug, deps), "sent-claims.jsonl");
}

// ---------------------------------------------------------------------------
// Slugify + dedupe
// ---------------------------------------------------------------------------

function slugifyName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * C#1: atomically reserve a slug by `mkdir(..., { recursive: false })`.
 * If the dir already exists, we get EEXIST and rotate to a timestamped
 * suffix (and optionally a random tail for sub-second collisions). This
 * closes the TOCTOU between the dirExists check and the mkdir that
 * previously let two concurrent createCampaign calls share a slug.
 *
 * Returns the reserved slug AND the directory path so the caller can
 * skip a redundant mkdir.
 */
async function reserveUniqueSlug(
  name: string,
  deps?: CampaignsDeps,
): Promise<{ slug: string; dir: string }> {
  const base = slugifyName(name);
  if (!base) throw new Error("name must produce a non-empty slug");
  const tryReserve = async (slug: string): Promise<{ slug: string; dir: string } | null> => {
    const dir = campaignDir(slug, deps);
    try {
      await fs.mkdir(dir, { recursive: false });
      return { slug, dir };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return null;
      // ENOENT on parent → make sure the parent root exists, then retry once.
      if (code === "ENOENT") {
        await fs.mkdir(rootDir(deps), { recursive: true });
        try {
          await fs.mkdir(dir, { recursive: false });
          return { slug, dir };
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw err2;
        }
      }
      throw err;
    }
  };

  const first = await tryReserve(base);
  if (first) return first;

  // Suffix with a tight YYYYMMDDHHMMSS so duplicates from rapid clicks
  // remain distinguishable but readable.
  const now = deps?.now?.() ?? new Date();
  const ts = now
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tail = attempt === 0
      ? ""
      : `-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0")}`;
    const candidate = `${base}-${ts}${tail}`;
    const reserved = await tryReserve(candidate);
    if (reserved) return reserved;
  }
  // Last-resort: append crypto random; if THAT loses too, surface the error.
  const lastTail = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  const last = await tryReserve(`${base}-${ts}-${lastTail}`);
  if (last) return last;
  throw new Error("could not reserve a unique campaign slug after retries");
}

// ---------------------------------------------------------------------------
// CSV helpers (lightweight; mirrors campaigns/targets.ts shape)
// ---------------------------------------------------------------------------

function parseCsvLines(text: string): string[] {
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
  if (cur.length) out.push(cur);
  return out;
}

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuote = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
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

/**
 * Normalize a CSV header cell to a canonical key.
 * Lower-cases, trims whitespace, and resolves common aliases so callers
 * don't have to special-case "Email" vs "email" vs "e-mail" etc.
 *
 * Fixes BUG_AUDIT #019: title-case / whitespace-padded headers were
 * silently dropped because matching used the raw header string.
 */
function normalizeHeader(h: string): string {
  const s = h.toLowerCase().trim();
  if (s === "e-mail" || s === "email address") return "email";
  if (s === "profile url" || s === "profile_url") return "profile_url";
  return s;
}

/**
 * Parse a roster CSV into structured rows.
 *
 * Header matching is case-insensitive and whitespace-tolerant. Exported so
 * unit tests (and callers that only need to preview a CSV) can call it
 * directly without creating a campaign.
 */
export function parseRosterCsv(text: string): RosterRow[] {
  const { rows } = _parseRosterCsvInternal(text);
  return rows;
}

function _parseRosterCsvInternal(text: string): { headers: string[]; rows: RosterRow[] } {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = parseCsvLines(text);
  if (lines.length === 0) return { headers: [], rows: [] };
  // Preserve raw headers for serialisation; normalise only for column lookup.
  const rawHeaders = parseCsvRow(lines[0]).map((h) => h.trim());
  const normHeaders = rawHeaders.map(normalizeHeader);
  const rows: RosterRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const fields = parseCsvRow(line);
    let name = "";
    let email = "";
    let company: string | undefined;
    const extras: Record<string, string> = {};
    for (let j = 0; j < normHeaders.length; j += 1) {
      const k = normHeaders[j];
      const v = (fields[j] ?? "").trim();
      if (k === "name") name = v;
      else if (k === "email") email = v;
      else if (k === "company") company = v;
      else if (k) extras[k] = v;
    }
    rows.push({ name, email, company, extras });
  }
  return { headers: rawHeaders, rows };
}

function serializeRosterCsv(rows: RosterRow[]): string {
  // Build header set: name, email, company first, then sorted extras.
  const extraKeys = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r.extras)) extraKeys.add(k);
  const headers = ["name", "email", "company", ...[...extraKeys].sort()];
  const out: string[] = [];
  out.push(headers.map(csvEscape).join(","));
  for (const r of rows) {
    const cells = headers.map((h) => {
      if (h === "name") return r.name;
      if (h === "email") return r.email;
      if (h === "company") return r.company ?? "";
      return r.extras[h] ?? "";
    });
    out.push(cells.map(csvEscape).join(","));
  }
  return out.join("\n") + "\n";
}

function rosterRowsFromInput(
  input: NewCampaignInput["audience"],
): RosterRow[] {
  if (input.kind === "csv") {
    return parseRosterCsv(input.csvText);
  }
  return input.rows.map((r) => {
    const { name, email, company, ...rest } = r;
    const extras: Record<string, string> = {};
    for (const [k, v] of Object.entries(rest)) {
      if (typeof v === "string") extras[k] = v;
    }
    return { name: String(name ?? ""), email: String(email ?? ""), company, extras };
  });
}

// ---------------------------------------------------------------------------
// JSONL helpers
// ---------------------------------------------------------------------------

async function readJsonl<T>(path: string): Promise<T[]> {
  let text: string;
  try {
    text = await fs.readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: T[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as T);
    } catch {
      // skip malformed line; safer than failing the whole list
    }
  }
  return out;
}

async function safeStat(p: string): Promise<{ mtimeMs: number } | null> {
  try {
    return await fs.stat(p);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Personalization (default)
// ---------------------------------------------------------------------------

function defaultPersonalize(template: CampaignTemplate, row: RosterRow): { subject: string; body: string } {
  const ctx: Record<string, string> = {
    name: row.name,
    email: row.email,
    company: row.company ?? "",
    ...row.extras,
  };
  const sub = (s: string) =>
    s.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k: string) =>
      Object.prototype.hasOwnProperty.call(ctx, k) ? ctx[k] : `{{${k}}}`,
    );
  return { subject: sub(template.subject), body: sub(template.body) };
}

// ---------------------------------------------------------------------------
// AI summary cache
// ---------------------------------------------------------------------------

interface CachedSummary {
  generatedAt: string;
  text: string;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

async function readCachedSummary(slug: string, deps?: CampaignsDeps): Promise<CachedSummary | null> {
  try {
    const text = await fs.readFile(aiSummaryCachePath(slug, deps), "utf8");
    return JSON.parse(text) as CachedSummary;
  } catch {
    return null;
  }
}

async function writeCachedSummary(slug: string, value: CachedSummary, deps?: CampaignsDeps): Promise<void> {
  await atomicWriteJson(aiSummaryCachePath(slug, deps), value);
}

async function getOrGenerateAiSummary(
  slug: string,
  config: CampaignConfig,
  deps?: CampaignsDeps,
): Promise<string> {
  const now = deps?.now?.() ?? new Date();
  const cached = await readCachedSummary(slug, deps);
  if (cached) {
    const age = now.getTime() - new Date(cached.generatedAt).getTime();
    if (age < ONE_DAY_MS && cached.text) return cached.text;
  }
  const invoke = deps?.invoke ?? (await loadDefaultInvoke());
  const summary = await generateAiSummary(invoke, config);
  await writeCachedSummary(slug, { generatedAt: now.toISOString(), text: summary }, deps);
  return summary;
}

async function generateAiSummary(
  invoke: BedrockInvoke,
  config: CampaignConfig,
): Promise<string> {
  const subject = config.template.subject ?? "";
  const bodyHead = (config.template.body ?? "").slice(0, 500);
  const prompt = `In ONE OR TWO short sentences, describe what this email outreach campaign is about. Focus on the goal — who it's for and what it's asking. Output the description only, no preface.\n\nSubject: ${subject}\nBody (truncated):\n${bodyHead}`;
  try {
    const r = await invoke({
      modelId: process.env.EMAIL_CAMPAIGN_SUMMARY_MODEL ?? env.LAMBDA_MODEL,
      prompt,
      maxTokens: 200,
    });
    return r.text.trim() || "(no description)";
  } catch (err) {
    // Fail soft — degraded summary beats throwing on the list endpoint.
    return `Outreach: ${subject || config.name}`;
  }
}

async function loadDefaultInvoke(): Promise<BedrockInvoke> {
  // Routed to Lambda Qwen 2026-05-07. Campaign AI summaries are 24h-cached
  // and feed list-view tooltips — async / batch shape — so Qwen is fine.
  const { qwenInvoke } = await import("@/lib/llm/qwen-chat");
  return async ({ modelId, prompt, maxTokens }) => {
    const reply = await qwenInvoke({ modelId, prompt, maxTokens: maxTokens ?? 1024 });
    return {
      text: reply.text,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
    };
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function createCampaign(
  opts: NewCampaignInput,
  deps?: CampaignsDeps,
): Promise<{ slug: string }> {
  if (!opts || !opts.name || typeof opts.name !== "string" || !opts.name.trim()) {
    throw new Error("name is required");
  }
  if (!opts.fromAccount || typeof opts.fromAccount !== "string") {
    throw new Error("fromAccount is required");
  }
  if (!opts.template || typeof opts.template.subject !== "string") {
    throw new Error("template.subject is required");
  }

  const reserved = await reserveUniqueSlug(opts.name, deps);
  const slug = reserved.slug;
  const dir = reserved.dir;

  const now = deps?.now?.() ?? new Date();
  const config: CampaignConfig = {
    slug,
    name: opts.name.trim(),
    createdAt: now.toISOString(),
    status: "active",
    sendMode: opts.sendMode,
    fromAccount: opts.fromAccount,
    template: { subject: opts.template.subject, body: opts.template.body },
  };
  await atomicWriteJson(configPath(slug, deps), config);

  const rosterRows = rosterRowsFromInput(opts.audience);
  await atomicWrite(rosterPath(slug, deps), serializeRosterCsv(rosterRows));

  const personalize = deps?.personalize ?? (async (t, r) => defaultPersonalize(t, r));
  // Sequential so personalize side-effects (AI calls in production) stay
  // ordered and we don't burst-call any provider.
  for (const row of rosterRows) {
    const { subject, body } = await personalize(config.template, row);
    const r: ResearchedRow = {
      email: row.email,
      name: row.name,
      subject,
      body,
      generatedAt: now.toISOString(),
    };
    await appendJsonlLine(researchedPath(slug, deps), r);
  }

  // Audit-event landmark; failure to write must not break campaign creation.
  try {
    const { appendEvent } = await import("@/server/audit");
    appendEvent({
      ts: now.getTime(),
      kind: "email.campaign.created",
      what: `created email campaign '${config.name}' (${slug})`,
      actor: "user",
      meta: { slug, fromAccount: config.fromAccount, recipientCount: rosterRows.length },
    });
  } catch {
    /* ignore */
  }

  return { slug };
}

export async function listCampaigns(deps?: CampaignsDeps): Promise<CampaignSummary[]> {
  const root = rootDir(deps);
  let entries: string[] = [];
  try {
    const dirents = await fs.readdir(root, { withFileTypes: true });
    entries = dirents
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      // B-3: skip on-disk dirs that aren't valid slugs (e.g. left-over
      // from older builds, manual edits) so we never accidentally pass
      // them into campaignDir.
      .filter(isSafeSlug);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: CampaignSummary[] = [];
  for (const slug of entries) {
    const summary = await loadSummary(slug, deps).catch(() => null);
    if (summary) out.push(summary);
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return out;
}

async function loadConfig(slug: string, deps?: CampaignsDeps): Promise<CampaignConfig | null> {
  try {
    const text = await fs.readFile(configPath(slug, deps), "utf8");
    return JSON.parse(text) as CampaignConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

async function loadRoster(slug: string, deps?: CampaignsDeps): Promise<RosterRow[]> {
  try {
    const text = await fs.readFile(rosterPath(slug, deps), "utf8");
    return parseRosterCsv(text);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function deriveStatus(
  config: CampaignConfig,
  sentRows: SentRow[],
  rosterCount: number,
): Promise<CampaignStatus> {
  if (config.status === "paused") return "paused";
  if (config.sendMode.kind === "scheduled" && sentRows.length === 0) return "scheduled";
  // BUG_AUDIT #106 (P2): only count SUCCESSFUL sends and require each
  // roster email to be successfully covered. Counting all sentRows
  // (including ok:false) used to mark a campaign "completed" even when
  // every send failed. Use unique successful recipient emails.
  if (rosterCount > 0) {
    const okEmails = new Set<string>();
    for (const r of sentRows) {
      if (r.ok && r.email) okEmails.add(r.email.toLowerCase());
    }
    if (okEmails.size >= rosterCount) return "completed";
  }
  return "active";
}

async function loadSummary(slug: string, deps?: CampaignsDeps): Promise<CampaignSummary | null> {
  const config = await loadConfig(slug, deps);
  if (!config) return null;
  const [sentRows, replyRows, roster] = await Promise.all([
    readJsonl<SentRow>(sentPath(slug, deps)),
    readJsonl<ReplyRow>(repliesPath(slug, deps)),
    loadRoster(slug, deps),
  ]);
  const status = await deriveStatus(config, sentRows, roster.length);
  const aiDescription = await getOrGenerateAiSummary(slug, config, deps);
  const lastActivity = await computeLastActivityAt(slug, config, deps);
  const sent = sentRows.filter((r) => r.ok).length;
  const replied = replyRows.length;
  const replyRatePct = sent === 0 ? 0 : Math.round((replied / sent) * 1000) / 10;
  return {
    slug,
    name: config.name,
    status,
    createdAt: config.createdAt,
    lastActivityAt: lastActivity,
    fromAccount: config.fromAccount,
    sent,
    replied,
    replyRatePct,
    aiDescription,
  };
}

async function computeLastActivityAt(
  slug: string,
  config: CampaignConfig,
  deps?: CampaignsDeps,
): Promise<string> {
  const candidates = [
    sentPath(slug, deps),
    repliesPath(slug, deps),
    researchedPath(slug, deps),
  ];
  let bestMs = 0;
  for (const p of candidates) {
    const st = await safeStat(p);
    if (st && st.mtimeMs > bestMs) bestMs = st.mtimeMs;
  }
  if (bestMs > 0) return new Date(bestMs).toISOString();
  return config.createdAt;
}

export async function getCampaign(
  slug: string,
  deps?: CampaignsDeps,
): Promise<CampaignDetail | null> {
  const summary = await loadSummary(slug, deps);
  if (!summary) return null;
  const config = await loadConfig(slug, deps);
  if (!config) return null;
  const [roster, researched, sentEntries, replies] = await Promise.all([
    loadRoster(slug, deps),
    readJsonl<ResearchedRow>(researchedPath(slug, deps)),
    readJsonl<SentRow>(sentPath(slug, deps)),
    readJsonl<ReplyRow>(repliesPath(slug, deps)),
  ]);
  return {
    ...summary,
    template: config.template,
    sendMode: config.sendMode,
    roster,
    researched,
    sentEntries,
    replies,
    sent: summary.sent,
  };
}

export async function pauseCampaign(slug: string, deps?: CampaignsDeps): Promise<void> {
  const config = await loadConfig(slug, deps);
  if (!config) throw new Error(`campaign not found: ${slug}`);
  if (config.status === "paused") return;
  config.status = "paused";
  await atomicWriteJson(configPath(slug, deps), config);
}

export async function resumeCampaign(slug: string, deps?: CampaignsDeps): Promise<void> {
  const config = await loadConfig(slug, deps);
  if (!config) throw new Error(`campaign not found: ${slug}`);
  if (config.status === "active") return;
  config.status = "active";
  await atomicWriteJson(configPath(slug, deps), config);
}

export async function deleteCampaign(slug: string, deps?: CampaignsDeps): Promise<void> {
  const dir = campaignDir(slug, deps);
  await fs.rm(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// runCampaign
// ---------------------------------------------------------------------------

export interface RunCampaignResult {
  status: "sent" | "scheduled" | "skipped";
  sent?: number;
  failed?: number;
  skipped?: number;
  at?: string;
  ok?: boolean;
  error?: string;
}

/**
 * Per-slug in-process guard set. While a slug is in this set, a parallel
 * `runCampaign(slug)` returns immediately with `ok: false`. This (combined
 * with the already-sent dedupe below) prevents duplicate sends caused by:
 *   - rapid retry clicks
 *   - scheduler wake-up overlapping a manual run
 *   - any other accidental concurrent invocation
 *
 * NOTE: this is in-process only. Cross-process concurrency would also need
 * `withOsFileLock`, but for the dashboard (single Node process) this is the
 * critical guard. The dedupe step below is the safety net even if a second
 * caller somehow slips through (e.g. multiple worker processes).
 */
const RUNNING_CAMPAIGNS = new Set<string>();

export async function runCampaign(
  slug: string,
  sendModeOverride?: SendMode,
  deps?: CampaignsDeps,
): Promise<RunCampaignResult> {
  const config = await loadConfig(slug, deps);
  if (!config) throw new Error(`campaign not found: ${slug}`);
  const effectiveMode = sendModeOverride ?? config.sendMode;

  // Persist the override into config so subsequent reads see the right mode.
  if (sendModeOverride && JSON.stringify(sendModeOverride) !== JSON.stringify(config.sendMode)) {
    config.sendMode = sendModeOverride;
    await atomicWriteJson(configPath(slug, deps), config);
  }

  if (effectiveMode.kind === "scheduled") {
    await atomicWriteJson(pendingRunsPath(slug, deps), {
      slug,
      at: effectiveMode.at,
      requestedAt: (deps?.now?.() ?? new Date()).toISOString(),
    });
    return { status: "scheduled", at: effectiveMode.at };
  }

  // BUG-B-2 guard: prevent concurrent runs of the same slug. A second
  // overlapping caller returns immediately rather than racing the
  // sent.jsonl append and double-billing every recipient.
  // Keyed by slug+rootDir so tests using different rootDirs don't collide.
  const guardKey = `${rootDir(deps)}::${slug}`;
  if (RUNNING_CAMPAIGNS.has(guardKey)) {
    return {
      status: "skipped",
      ok: false,
      error: "campaign run already in progress",
      sent: 0,
      failed: 0,
      skipped: 0,
    };
  }
  RUNNING_CAMPAIGNS.add(guardKey);
  // BUG_AUDIT #025 (P1): the in-process Set above stops two callers in
  // the SAME node process, but two dashboard processes (manual run +
  // scheduler tick on a second worker) could both pass the membership
  // check and race the sent.jsonl append. Hold a cross-process file
  // lock for the duration of the send loop. Lock key derived from the
  // sent.jsonl path so anything else reading/writing through
  // `withOsFileLock(sentPath...)` (e.g. future reconcile tasks) shares
  // it. Generous timeout because a long campaign legitimately holds
  // the lock for minutes.
  const sendLockPath = sentPath(slug, deps);
  try {
    return await withOsFileLock(
      sendLockPath,
      async () => {
        const researched = await readJsonl<ResearchedRow>(researchedPath(slug, deps));
        const send = deps?.sendViaOutlook ?? realSendViaOutlook;
        const sleep = deps?.sleep ?? defaultSleep;

        // BUG-B-2 dedupe: load prior sent.jsonl and skip recipients we've
        // already successfully sent to. This makes runCampaign idempotent
        // across multiple invocations (e.g. retry-after-partial-failure).
        const priorSent = await readJsonl<SentRow>(sentPath(slug, deps));
        const alreadySent = new Set<string>();
        for (const r of priorSent) {
          if (r.ok && r.email) alreadySent.add(r.email.toLowerCase());
        }
        // BUG_AUDIT #026 (P1): also load any in-flight CLAIMS from a
        // prior crashed run so we don't re-send a row whose external
        // delivery succeeded but whose terminal sent.jsonl append never
        // landed. The claim file is the durable "I'm about to send X"
        // marker. On startup, treat claimed-but-not-committed rows as
        // "completed with unknown outcome" — we record a recovery
        // sentRow (ok:false, recovery=true) so the campaign visibly
        // pauses on the recipient and a human can reconcile.
        const claimsPath = sentClaimsPath(slug, deps);
        const claimedKeys = await loadClaimedKeys(claimsPath);
        const committedKeys = new Set<string>();
        for (const r of priorSent) {
          if (r.email) committedKeys.add(`${slug}:${r.email.toLowerCase()}`);
        }
        const orphanClaims = [...claimedKeys].filter(
          (k) => !committedKeys.has(k),
        );
        for (const key of orphanClaims) {
          // Guard against re-sending a recipient whose claim was
          // recorded but whose commit was lost; the operator can clear
          // these manually after reconciling against the provider.
          const email = key.startsWith(`${slug}:`) ? key.slice(slug.length + 1) : "";
          if (email) alreadySent.add(email);
          // Track the recovered orphan as committed so the retry path
          // below treats it as settled (not a duplicate-claim block).
          committedKeys.add(key);
          // Record a terminal recovery row so deriveStatus and the UI
          // can see that the recipient was attempted but the outcome
          // is unknown.
          const recoveryRow: SentRow = {
            email,
            name: "",
            subject: "",
            sentAt: (deps?.now?.() ?? new Date()).toISOString(),
            fromAccount: config.fromAccount,
            ok: false,
            error:
              "recovered orphan claim — provider outcome unknown; reconcile manually",
          };
          // Already inside withOsFileLock(sentPath(...)) for this run,
          // so use the lighter in-process appendJsonlLine — calling
          // commitJournalEntry would re-attempt the same OS lockfile
          // and deadlock.
          await appendJsonlLine(sentPath(slug, deps), recoveryRow);
        }

        let sent = 0;
        let failed = 0;
        let skipped = 0;
        // Build the work list first so the inter-send pacer correctly identifies
        // the *last* row to send (and skips its trailing sleep).
        // BUG_AUDIT #105 (P2): also dedupe within researched.jsonl
        // itself — a duplicated recipient row would otherwise be sent
        // twice within a single run because `alreadySent` was only
        // populated AFTER each loop iteration.
        const toSend: ResearchedRow[] = [];
        const seenInRun = new Set<string>();
        for (const row of researched) {
          const norm = row.email?.toLowerCase().trim() ?? "";
          if (!norm) {
            skipped += 1;
            continue;
          }
          if (alreadySent.has(norm) || seenInRun.has(norm)) {
            skipped += 1;
            continue;
          }
          seenInRun.add(norm);
          toSend.push(row);
        }

        for (let i = 0; i < toSend.length; i += 1) {
          const row = toSend[i]!;
          const sentAt = (deps?.now?.() ?? new Date()).toISOString();
          // BUG_AUDIT #026 (P1): place the durable claim BEFORE the
          // external send. If the process dies between send and
          // commit, the next run sees the claim and refuses to re-send.
          //
          // Compatibility note: a claim from a PRIOR run that was
          // already committed (success or terminal failure) is NOT a
          // duplicate — it was settled. claimRecipient returns
          // "duplicate" on raw key presence, so we short-circuit by
          // comparing to committedKeys first. This preserves the
          // existing retry-failed-rows behavior while still blocking
          // ORPHAN claims (orphan recovery wrote a sent.jsonl row
          // above, which puts the key in committedKeys, so a recovered
          // orphan also won't be re-sent here).
          const idemKey = `${slug}:${row.email.toLowerCase().trim()}`;
          if (!committedKeys.has(idemKey)) {
            const claim = await claimRecipient(claimsPath, {
              key: idemKey,
              email: row.email,
              claimedAt: sentAt,
            });
            if (claim.status === "duplicate") {
              // Defensive: another row in THIS run already claimed.
              skipped += 1;
              continue;
            }
          }
          let result: OutlookEmailSendResult;
          try {
            result = await send({
              to: [row.email],
              subject: row.subject,
              body: row.body,
              fromAccount: config.fromAccount,
            });
          } catch (err) {
            result = { ok: false, error: (err as Error).message };
          }
          const sentRow: SentRow = {
            email: row.email,
            name: row.name,
            subject: row.subject,
            outlookMessageId: result.ok ? result.messageId : undefined,
            sentAt,
            fromAccount: config.fromAccount,
            ok: result.ok,
            error: result.ok ? undefined : result.error,
          };
          // Commit terminal row under its own per-file lock — distinct
          // from the campaign-wide sendLockPath we hold across the whole
          // run, but compatible because withOsFileLock keys on the
          // file path passed in.
          await appendJsonlLine(sentPath(slug, deps), sentRow);
          if (result.ok) {
            sent += 1;
            // Track inline so a single-run loop doesn't redundantly send if
            // the researched.jsonl somehow has the same email twice.
            alreadySent.add(row.email.toLowerCase());
          } else {
            failed += 1;
          }
          // 1s pacer between sends; tests inject a no-op sleep to skip the wait.
          if (i < toSend.length - 1) {
            try {
              await sleep(1000);
            } catch {
              /* ignore */
            }
          }
        }
        return { status: "sent" as const, sent, failed, skipped };
      },
      // 30 minutes — long campaigns legitimately hold the lock that long.
      { timeoutMs: 30 * 60_000 },
    );
  } finally {
    RUNNING_CAMPAIGNS.delete(guardKey);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// getReplyStats
// ---------------------------------------------------------------------------

export interface ReplyStats {
  sent: number;
  replied: number;
  replyRatePct: number;
  aiSummary: string;
}

export async function getReplyStats(
  slug: string,
  deps?: CampaignsDeps,
): Promise<ReplyStats> {
  const config = await loadConfig(slug, deps);
  if (!config) {
    return { sent: 0, replied: 0, replyRatePct: 0, aiSummary: "" };
  }
  const [sentRows, replyRows] = await Promise.all([
    readJsonl<SentRow>(sentPath(slug, deps)),
    readJsonl<ReplyRow>(repliesPath(slug, deps)),
  ]);
  const sent = sentRows.filter((r) => r.ok).length;
  const replied = replyRows.length;
  const replyRatePct = sent === 0 ? 0 : Math.round((replied / sent) * 1000) / 10;
  const aiSummary = await getOrGenerateAiSummary(slug, config, deps);
  return { sent, replied, replyRatePct, aiSummary };
}

// ---------------------------------------------------------------------------
// matchReplyToCampaign
// ---------------------------------------------------------------------------

export interface IncomingReply {
  fromEmail: string;
  subject: string;
  threadId: string;
  receivedAt: string;
  /** Lowercased keys preferred but we tolerate either case. */
  headers: Record<string, string>;
}

export interface MatchResult {
  slug: string;
  matchedBy: "header" | "subject+email";
}

function getHeader(h: Record<string, string>, name: string): string | undefined {
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === name.toLowerCase()) return h[k];
  }
  return undefined;
}

/**
 * Try to attribute an incoming reply to a campaign. Two strategies:
 *  1. Header match: incoming has `X-Openclaw-Campaign: <slug>`.
 *  2. Subject+email: sender appears in the campaign's sent.jsonl AND
 *     subject starts with `Re: ` and matches a sent subject for the same
 *     recipient.
 *
 * On match, append a row to `replies.jsonl` for the matching campaign so
 * `getReplyStats` picks it up immediately.
 */
export async function matchReplyToCampaign(
  reply: IncomingReply,
  deps?: CampaignsDeps,
): Promise<MatchResult | null> {
  const root = rootDir(deps);
  let entries: string[] = [];
  try {
    const dirents = await fs.readdir(root, { withFileTypes: true });
    entries = dirents
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      // B-3: only operate on validated slugs so a malicious
      // X-Openclaw-Campaign header value can't escape the root.
      .filter(isSafeSlug);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  // Strategy 1: header match (definitive)
  const hdrSlug = getHeader(reply.headers, "X-Openclaw-Campaign");
  if (hdrSlug && isSafeSlug(hdrSlug) && entries.includes(hdrSlug)) {
    await appendReply(hdrSlug, reply, "header", deps);
    return { slug: hdrSlug, matchedBy: "header" };
  }

  // Strategy 2: subject+email
  // C#8: when more than one campaign matches the (recipient email, base
  // subject) pair, we cannot safely attribute the reply — refuse rather
  // than silently choosing the directory iteration winner. We tie-break by
  // the candidate whose sentAt is closest to (and not after) the reply
  // receivedAt so a reasonable single match still works.
  if (!/^re:\s/i.test(reply.subject)) return null;
  const baseSubject = reply.subject.replace(/^(?:re:\s*)+/i, "").trim();

  type Candidate = { slug: string; sentRow: SentRow };
  // C#8 (rescue follow-up): rank ALL matching sent rows per campaign,
  // not just the first one. A campaign may have sent the same subject
  // to the same recipient more than once (re-send after bounce), and
  // we want the most recent send that's still <= receivedAt to win the
  // tie-break — not the first sent.jsonl line we happen to encounter.
  const candidates: Candidate[] = [];
  for (const slug of entries) {
    const sentRows = await readJsonl<SentRow>(sentPath(slug, deps));
    for (const r of sentRows) {
      if (
        r.ok &&
        r.email.toLowerCase() === reply.fromEmail.toLowerCase() &&
        r.subject.trim() === baseSubject
      ) {
        candidates.push({ slug, sentRow: r });
      }
    }
  }

  if (candidates.length === 0) return null;

  // Distinct campaigns matched by this (recipient, subject) pair —
  // ambiguity is determined at the campaign level, not per send row.
  const distinctSlugs = new Set(candidates.map((c) => c.slug));
  let chosen: Candidate;
  if (distinctSlugs.size === 1) {
    // All matches belong to one campaign — pick the row with the
    // greatest sentAt that's still <= receivedAt (most recent send).
    const replyMs = Date.parse(reply.receivedAt);
    const ranked = candidates
      .map((c) => ({ c, sentMs: Date.parse(c.sentRow.sentAt ?? "") }))
      .filter((x) => Number.isFinite(x.sentMs))
      .filter((x) => !Number.isFinite(replyMs) || x.sentMs <= replyMs)
      .sort((a, b) => b.sentMs - a.sentMs);
    chosen = ranked[0]?.c ?? candidates[0]!;
  } else {
    // Ambiguous: more than one campaign sent this exact (recipient,subject)
    // pair. Use the latest sentAt that is <= reply.receivedAt as the
    // tie-breaker. If we cannot disambiguate (no sentAt is <= reply or
    // the top two distinct-slug candidates are tied), refuse — log
    // and return null.
    const replyMs = Date.parse(reply.receivedAt);
    const ranked = candidates
      .map((c) => ({ c, sentMs: Date.parse(c.sentRow.sentAt ?? "") }))
      .filter((x) => Number.isFinite(x.sentMs))
      .filter((x) => !Number.isFinite(replyMs) || x.sentMs <= replyMs)
      .sort((a, b) => b.sentMs - a.sentMs);
    if (ranked.length === 0) {
      console.warn(
        `[email/campaigns] refusing ambiguous reply attribution for ${reply.fromEmail} subject=${JSON.stringify(baseSubject)} candidates=${[...distinctSlugs].join(",")}`,
      );
      return null;
    }
    // Two DIFFERENT campaigns at the same top sentMs → cannot tie-break.
    const top = ranked[0]!;
    const tiedAtTop = ranked.filter((x) => x.sentMs === top.sentMs);
    const tiedSlugs = new Set(tiedAtTop.map((x) => x.c.slug));
    if (tiedSlugs.size >= 2) {
      console.warn(
        `[email/campaigns] refusing ambiguous reply attribution (tied sentAt across distinct campaigns) for ${reply.fromEmail} candidates=${[...distinctSlugs].join(",")}`,
      );
      return null;
    }
    chosen = top.c;
  }

  await appendReply(chosen.slug, reply, "subject+email", deps);
  return { slug: chosen.slug, matchedBy: "subject+email" };
}

async function appendReply(
  slug: string,
  reply: IncomingReply,
  matchedBy: "header" | "subject+email",
  deps?: CampaignsDeps,
): Promise<void> {
  const path = repliesPath(slug, deps);
  // C#7 (rescue follow-up): hold the per-file lock across the entire
  // read→dedupe-check→append cycle. Otherwise two concurrent matcher
  // runs can each read no existing row and each append, producing the
  // duplicate the dedupe was meant to prevent. `withFileLock` is the
  // same in-process mutex `appendJsonlLine` uses, so wrapping here
  // serializes both readers AND the eventual append against any other
  // appender on this path.
  await fs.mkdir(/* turbopackIgnore: true */ campaignDir(slug, deps), { recursive: true });
  await withFileLock(path, async () => {
    let existing: ReplyRow[] = [];
    try {
      existing = await readJsonl<ReplyRow>(path);
    } catch {
      /* read errors are non-fatal — fall through to append. */
    }
    for (const e of existing) {
      if (
        e.threadId === reply.threadId &&
        e.receivedAt === reply.receivedAt
      ) {
        return;
      }
    }
    const row: ReplyRow = {
      email: reply.fromEmail,
      threadId: reply.threadId,
      receivedAt: reply.receivedAt,
      subject: reply.subject,
      matchedBy,
    };
    // Append via raw fs.appendFile — we already hold the mutex; calling
    // appendJsonlLine here would attempt to re-acquire and serialize.
    await fs.appendFile(path, JSON.stringify(row) + "\n", "utf8");
  });
}
