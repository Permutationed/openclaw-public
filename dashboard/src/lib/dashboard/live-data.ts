import { existsSync, statSync } from "node:fs";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { env } from "@/lib/env";
import { listCampaigns, type CampaignSummary } from "@/lib/campaigns/list";
import { readTargets } from "@/lib/campaigns/targets";
import { loadAutomations, type AutomationEntry } from "@/lib/flows/automations-config";
import { openLeadsDb } from "@/lib/leads/db";
import { getGbrainStatsCached, type GbrainStats } from "@/lib/gbrain";
import { readInbox, type InboxThread } from "@/lib/linkedin-bot/inbox";
import { readAcceptanceState } from "@/lib/linkedin-bot/acceptance";
import { PROFILE_DIR as LINKEDIN_PROFILE_DIR } from "@/lib/linkedin-bot/playwright-driver";
import { loadMode, isPaused } from "@/lib/x/mode";
import { reconcileXQueue } from "@/lib/x/state";
import { isPostizConfigured } from "@/lib/channels/x";
import { isXBrowserConfigured } from "@/lib/channels/x-browser";
import type { SessionMeta } from "@/lib/types";
import { fmtRelative as canonicalFmtRelative } from "@/lib/utils";

const SESSION_PAGE_LIMIT = 80;

type JsonObject = Record<string, unknown>;

export type LiveApprovalStatus = "pending" | "approved" | "denied" | "timed_out";

export interface LiveApproval {
  id: string;
  agent: string;
  prompt: string;
  context: string | null;
  status: LiveApprovalStatus;
  source: string;
  createdAt: number;
  decidedAt: number | null;
}

export interface LiveCampaign extends CampaignSummary {
  sentOk: number;
  /** BUG-A4-9: today-only successful send count, used by quota math. */
  sentOkToday?: number;
  sentFailed: number;
  dryRun: number;
  lastSentAt: string | null;
}

export interface EmailAuditEntry {
  id: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  messageId: string;
  timestamp: string;
  ok: boolean;
}

export interface XChannelState {
  mode: Awaited<ReturnType<typeof loadMode>>;
  paused: boolean;
  postizConfigured: boolean;
  browserConfigured: boolean;
  queue: JsonObject[];
  sent: JsonObject[];
  errors: JsonObject[];
}

export interface LinkedInSnapshot {
  profileConfigured: boolean;
  profileMtimeIso: string | null;
  threads: InboxThread[];
  pendingInvites: number;
  pendingDigestSize: number;
  lastPollAt: string | null;
  connectionTargets: Array<{
    slug: string;
    name: string;
    profileUrl: string;
    status: string;
  }>;
  usedToday: number;
}

export interface AutomationSnapshot {
  name: string;
  entry: AutomationEntry;
}

export function fmtClock(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "--:--";
  // E2-21: collapse the redundant ternary — `new Date(...)` accepts both number and string.
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtDate(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  // E2-21: collapse the redundant ternary — `new Date(...)` accepts both number and string.
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "unknown";
  return d.toISOString().slice(0, 10);
}

function pickString(obj: JsonObject, keys: readonly string[], fallback: string): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") return v;
  }
  return fallback;
}

export function fmtRelative(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  const iso = typeof value === "number" ? new Date(value).toISOString() : value;
  return canonicalFmtRelative(iso, { fallback: "unknown" });
}

export async function loadSessionMetas(limit = SESSION_PAGE_LIMIT): Promise<SessionMeta[]> {
  const dir = env.SESSIONS_DIR;
  const idxPath = join(dir, "sessions.json");
  try {
    const raw = await fs.readFile(idxPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const values = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as JsonObject).sessions)
        ? ((parsed as JsonObject).sessions as unknown[])
        : [];
    return values
      .map((s) => normalizeSessionMeta(s))
      .filter((x): x is SessionMeta => x !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  } catch {
    return sniffSessionFiles(dir, limit);
  }
}

export async function countSessionsSince(sinceMs: number): Promise<number> {
  // Fix BUG_AUDIT #095: derive the count from the full data set, NOT from the
  // page-capped list. Reading sessions.json without slicing gives an accurate
  // total; if the JSON index is absent we fall back to counting .jsonl files by
  // mtime (cheap — no content sniffing).
  const dir = env.SESSIONS_DIR;
  const idxPath = join(dir, "sessions.json");
  try {
    const raw = await fs.readFile(idxPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const values: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as JsonObject).sessions)
        ? ((parsed as JsonObject).sessions as unknown[])
        : [];
    // Normalise each entry so we can read updatedAt reliably; skip malformed entries.
    return values
      .map((s) => normalizeSessionMeta(s))
      .filter((x): x is SessionMeta => x !== null)
      .filter((s) => Date.parse(s.updatedAt) >= sinceMs).length;
  } catch {
    // Fallback: count .jsonl files whose mtime satisfies the predicate.
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      let count = 0;
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
        try {
          const st = await fs.stat(join(dir, ent.name));
          if (st.mtimeMs >= sinceMs) count++;
        } catch {
          /* skip unreadable entries */
        }
      }
      return count;
    } catch {
      return 0;
    }
  }
}

function normalizeSessionMeta(input: unknown): SessionMeta | null {
  if (!input || typeof input !== "object") return null;
  const o = input as JsonObject;
  const id = typeof o.id === "string" ? o.id : null;
  if (!id) return null;
  const createdAt = pickString(o, ["createdAt", "created_at"], new Date(0).toISOString());
  const updatedAt = pickString(o, ["updatedAt", "updated_at"], createdAt);
  return {
    id,
    title: typeof o.title === "string" ? o.title : undefined,
    createdAt,
    updatedAt,
    cwd: typeof o.cwd === "string" ? o.cwd : undefined,
    events: typeof o.events === "number" ? o.events : 0,
  };
}

async function sniffSessionFiles(dir: string, limit: number): Promise<SessionMeta[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const candidates: { name: string; mtimeMs: number }[] = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      try {
        const st = await fs.stat(join(dir, ent.name));
        candidates.push({ name: ent.name, mtimeMs: st.mtimeMs });
      } catch {
        /* skip */
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const out: SessionMeta[] = [];
    for (const c of candidates.slice(0, limit)) {
      const meta = await sniffJsonlSession(join(dir, c.name), c.name);
      if (meta) out.push(meta);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

async function sniffJsonlSession(filePath: string, name: string): Promise<SessionMeta | null> {
  try {
    const stat = await fs.stat(filePath);
    // E2-20: read up to 64KB and grow up to 1MB if no newline is found yet.
    // The previous fixed 8KB read silently fell back to filename-only metadata
    // for sessions whose first event included a long prompt or attached image.
    const MAX_SNIFF_BYTES = 1_000_000;
    let bytesToRead = Math.min(64 * 1024, Math.max(8192, stat.size));
    let firstLine = "";
    let buf = Buffer.alloc(0);
    const fh = await fs.open(filePath, "r");
    try {
      while (true) {
        const sized = Buffer.alloc(Math.min(bytesToRead, stat.size));
        await fh.read(sized, 0, sized.length, 0);
        buf = sized;
        const text = buf.toString("utf8");
        const newlineIdx = text.indexOf("\n");
        if (newlineIdx >= 0) {
          firstLine = text.slice(0, newlineIdx);
          break;
        }
        if (bytesToRead >= stat.size || bytesToRead >= MAX_SNIFF_BYTES) {
          firstLine = text;
          break;
        }
        bytesToRead = Math.min(bytesToRead * 2, MAX_SNIFF_BYTES, stat.size);
      }
    } finally {
      await fh.close();
    }
    let parsed: JsonObject = {};
    try {
      parsed = JSON.parse(firstLine) as JsonObject;
    } catch {
      /* keep fallback */
    }
    const id = pickString(parsed, ["sessionId", "session_id", "id"], name.replace(/\.jsonl$/, ""));
    const ts =
      typeof parsed.timestamp === "string"
        ? parsed.timestamp
        : stat.mtime.toISOString();
    return {
      id,
      createdAt: ts,
      updatedAt: stat.mtime.toISOString(),
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
      events: 0,
    };
  } catch {
    return null;
  }
}

// Log approval-DB open failures only once so a permanently-misconfigured
// path doesn't spam the logs every dashboard render.
let approvalOpenFailureLogged = false;

// E2-17: track whether the last call returned successfully so callers can
// distinguish "no pending approvals" from "approvals DB unreachable" rather
// than silently rendering 0 in both cases. The home page reads this flag.
let approvalLoadOk = true;

export function isApprovalLoadOk(): boolean {
  return approvalLoadOk;
}

export function loadApprovals(limit = 100): LiveApproval[] {
  const dbPath = join(env.OPENCLAW_DIR, "approval-bridge", "data", "queue.sqlite");
  if (!existsSync(dbPath)) {
    approvalLoadOk = false;
    return [];
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT id, agent, prompt, context, status, created_at, decided_at, source
           FROM approvals
          ORDER BY created_at DESC
          LIMIT ?`,
      )
      .all(limit)
      .map((row) => {
        const r = row as Record<string, unknown>;
        return {
          id: String(r.id),
          agent: String(r.agent),
          prompt: String(r.prompt),
          context: typeof r.context === "string" ? r.context : null,
          status: String(r.status) as LiveApprovalStatus,
          source: String(r.source ?? "tier1"),
          createdAt: Number(r.created_at),
          decidedAt: typeof r.decided_at === "number" ? r.decided_at : null,
        };
      });
    // E2-17: log the recovery so operators can see when the WAL flap heals.
    if (approvalOpenFailureLogged) {
      console.info(`[live-data] loadApprovals: ${dbPath} now readable again`);
      approvalOpenFailureLogged = false;
    }
    approvalLoadOk = true;
    return rows;
  } catch (err) {
    // Surface the reason once. WAL'd source DBs need the -wal/-shm sidecars
    // readable; a bad permission setup silently emptied the approvals UI
    // before this log existed.
    if (!approvalOpenFailureLogged) {
      console.warn(
        `[live-data] loadApprovals: failed to open ${dbPath}: ${(err as Error).message}`,
      );
      approvalOpenFailureLogged = true;
    }
    approvalLoadOk = false;
    return [];
  } finally {
    db?.close();
  }
}

export function countLeadsByAction(): Record<string, number> {
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  if (!existsSync(dbPath)) return {};
  const db = openLeadsDb(dbPath);
  try {
    // BUG_AUDIT #135 (P3): use the full-table SQL aggregate instead of
    // materializing the latest 500 rows. The previous list-then-tally
    // loop silently undercounted any installation with more than 500
    // total leads, so dashboard tiles capped at 500. SQL GROUP BY
    // returns the exact count in constant memory.
    return db.countLeadsByActionAll();
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export async function listLiveCampaigns(): Promise<LiveCampaign[]> {
  const campaigns = (await listCampaigns()).filter(
    (c) => !c.slug.startsWith("_"),
  );
  return Promise.all(campaigns.map(loadCampaignStats));
}

async function loadCampaignStats(campaign: CampaignSummary): Promise<LiveCampaign> {
  const sentLog = join(campaign.dir, "sent.log");
  const rows = await readJsonl(sentLog);
  const sentOk = rows.filter((r) => r.ok === true && r.dryRun !== true).length;
  // Exclude dryRun rows from sentFailed: a dry-run row with `ok:false`
  // would otherwise count in BOTH `sentFailed` and `dryRun`, double-
  // accounting failed dry runs.
  const sentFailed = rows.filter((r) => r.ok === false && r.dryRun !== true).length;
  const dryRun = rows.filter((r) => r.dryRun === true).length;
  // E2-40: parse-and-sort numerically rather than lexicographically; a single
  // misformatted (non-ISO) timestamp would otherwise poison the ordering and
  // produce a meaningless lastSentAt.
  const tsCandidates = rows
    .map((r) => (typeof r.ts === "string" ? r.ts : null))
    .filter((v): v is string => Boolean(v))
    .map((ts) => ({ raw: ts, ms: Date.parse(ts) }))
    .filter((entry) => Number.isFinite(entry.ms));
  tsCandidates.sort((a, b) => a.ms - b.ms);
  const lastSentAt = tsCandidates.at(-1)?.raw ?? null;
  // previously the daily quota counted lifetime sentOk for any
  // campaign with `lastSentAt` today. One send today against a campaign
  // with a long history made the quota look fully consumed and blocked
  // outreach. Compute today-only sentOk by filtering rows by timestamp.
  const since = startOfLocalDayMs();
  const sentOkToday = rows.filter((r) => {
    if (!(r.ok === true && r.dryRun !== true)) return false;
    const ts = typeof r.ts === "string" ? Date.parse(r.ts) : NaN;
    return Number.isFinite(ts) && ts >= since;
  }).length;
  return { ...campaign, sentOk, sentOkToday, sentFailed, dryRun, lastSentAt };
}

export async function listEmailAudits(limit = 50): Promise<EmailAuditEntry[]> {
  const dir = join(env.RUNS_DIR, "email-outbox");
  let entries: { path: string; mtimeMs: number }[] = [];
  try {
    const raw = await fs.readdir(dir, { withFileTypes: true });
    entries = await Promise.all(
      raw
        .filter((ent) => ent.isFile() && ent.name.endsWith(".json"))
        .map(async (ent) => {
          const path = join(dir, ent.name);
          const st = await fs.stat(path);
          return { path, mtimeMs: st.mtimeMs };
        }),
    );
  } catch {
    return [];
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out: EmailAuditEntry[] = [];
  for (const entry of entries.slice(0, limit)) {
    try {
      const parsed = JSON.parse(await fs.readFile(entry.path, "utf8")) as JsonObject;
      const messageId = str(parsed.messageId) ?? basename(entry.path, ".json");
      out.push({
        id: messageId,
        from: str(parsed.from) ?? "Outlook",
        to: stringArray(parsed.to),
        subject: str(parsed.subject) ?? "(no subject)",
        body: str(parsed.body) ?? "",
        messageId,
        timestamp:
          str(parsed.timestamp) ??
          str(parsed.createdAt) ??
          new Date(entry.mtimeMs).toISOString(),
        ok: parsed.ok !== false,
      });
    } catch {
      /* skip malformed audit file */
    }
  }
  return out;
}

export async function loadXChannelState(): Promise<XChannelState> {
  const dir = join(env.HOME, ".openclaw", "dashboard", "channels", "x");
  const [mode, paused, postizConfigured, browserConfigured, rawQueue, sent] = await Promise.all([
    loadMode(),
    isPaused(),
    isPostizConfigured(),
    isXBrowserConfigured(),
    readJsonl(join(dir, "queue.jsonl")),
    readJsonl(join(dir, "sent.jsonl")),
  ]);
  const { queue, failed } = reconcileXQueue(rawQueue, sent);
  return {
    mode,
    paused,
    postizConfigured,
    browserConfigured,
    queue,
    sent,
    errors: failed,
  };
}

// 30s cache around the LinkedIn snapshot. The dashboard refreshes
// infrequently and the underlying work is multi-second sync I/O
// (statSync + Promise.all of multi-JSONL reads). Caching keeps the
// dashboard request path snappy.
const LINKEDIN_SNAPSHOT_CACHE_MS = 30_000;
let linkedInSnapshotCache:
  | { ts: number; snapshot: LinkedInSnapshot }
  | undefined;

// E2-18: explicit cache-bust so any endpoint that mutates LinkedIn state
// (send invite, mark accepted, etc.) can invalidate the snapshot and the
// next /settings or /linkedin render reflects the change immediately.
export function invalidateLinkedInSnapshot(): void {
  linkedInSnapshotCache = undefined;
}

export async function loadLinkedInSnapshot(): Promise<LinkedInSnapshot> {
  if (
    linkedInSnapshotCache &&
    Date.now() - linkedInSnapshotCache.ts < LINKEDIN_SNAPSHOT_CACHE_MS
  ) {
    return linkedInSnapshotCache.snapshot;
  }
  const cookiePath = join(LINKEDIN_PROFILE_DIR, "Default", "Cookies");
  const legacyCookiePath = join(
    env.HOME,
    ".openclaw",
    "dashboard",
    "playwright",
    "li-profile",
    "Default",
    "Cookies",
  );
  const activeCookiePath = existsSync(cookiePath) ? cookiePath : legacyCookiePath;
  const profileConfigured = existsSync(activeCookiePath) && safeSize(activeCookiePath) > 0;
  const profileMtimeIso = profileConfigured
    ? new Date(statSync(activeCookiePath).mtimeMs).toISOString()
    : null;
  const [inbox, acceptance, campaigns] = await Promise.all([
    readInbox(),
    readAcceptanceState(),
    listLiveCampaigns(),
  ]);
  const targets: LinkedInSnapshot["connectionTargets"] = [];
  for (const campaign of campaigns) {
    const read = await readTargets(campaign.slug).catch(() => null);
    if (!read) continue;
    for (const row of read.rows) {
      const profileUrl = row.profile_url.trim();
      if (!profileUrl) continue;
      const status = row.extra.status ?? row.extra.status_invite ?? "pending";
      if (status === "sent" || status === "accepted") continue;
      targets.push({
        slug: campaign.slug,
        name: row.name || profileUrl,
        profileUrl,
        status,
      });
    }
  }
  // use the per-campaign today-only count (`sentOkToday`)
  // computed in loadCampaignStats. Falls back to the lifetime-only
  // approximation only for legacy campaigns where the field is absent.
  const usedToday = campaigns.reduce((sum, c) => {
    if (typeof c.sentOkToday === "number") return sum + c.sentOkToday;
    return sum;
  }, 0);
  const latestThreads = dedupeThreads(inbox.threads);
  const snapshot: LinkedInSnapshot = {
    profileConfigured,
    profileMtimeIso,
    threads: latestThreads,
    pendingInvites: Object.values(acceptance.perTarget).filter(
      (t) => t.lastStatus === "pending",
    ).length,
    pendingDigestSize: acceptance.pendingDigest.length,
    lastPollAt: acceptance.lastPollAt ?? null,
    connectionTargets: targets.slice(0, 20),
    usedToday,
  };
  linkedInSnapshotCache = { ts: Date.now(), snapshot };
  return snapshot;
}

export async function loadAutomationSnapshots(): Promise<AutomationSnapshot[]> {
  const cfg = await loadAutomations();
  return Object.entries(cfg.flows)
    .map(([name, entry]) => ({ name, entry }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadKnowledgeStats(): Promise<GbrainStats | null> {
  try {
    return await getGbrainStatsCached();
  } catch {
    return null;
  }
}

export async function readJsonl(file: string): Promise<JsonObject[]> {
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  const out: JsonObject[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") out.push(parsed as JsonObject);
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

// E2-19: returns the local-time start-of-day in ms-since-epoch. On the day
// of a DST transition the boundary is ambiguous (the day is 23 or 25 hours
// long), so quota math derived from this can be off by ±1h twice a year. If
// strict DST handling becomes important, normalize via Intl.DateTimeFormat
// parts in the user's TZ instead of relying on Date.setHours.
export function startOfLocalDayMs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dedupeThreads(threads: InboxThread[]): InboxThread[] {
  const byKey = new Map<string, InboxThread>();
  for (const thread of threads) {
    const prior = byKey.get(thread.threadKey);
    if (!prior || thread.capturedAt.localeCompare(prior.capturedAt) > 0) {
      byKey.set(thread.threadKey, thread);
    }
  }
  return [...byKey.values()].sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
}

function safeSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value];
  return [];
}
