/**
 * linkedin-stats.ts
 *
 * Data sources:
 *   - ~/.openclaw/dashboard/linkedin/acceptance-state.json
 *     (written by linkedin-bot/acceptance.ts::pollAcceptance)
 *     perTarget: Record<url, {lastStatus:'pending'|'accepted'|'withdrawn'|'unknown', ...}>
 *     pendingDigest: items accepted but not yet digested — these need a reply
 *
 *   - ~/Documents/openclaw-runs/campaigns/<slug>/sent.log  (JSONL)
 *     Each line: {profileUrl, ok, note, ts:ISO, dryRun?, turns?}
 *     Written by linkedin-bot/runner.ts::appendSent
 *
 * sender-state.ts only exposes per-slug in-memory runtime status and
 * writeSenderStatus/readSenderStatus (process snapshot). Neither returns
 * a queryable history of all requests, so we read the source files directly.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { campaignsDir } from "@/lib/dashboard/paths";

const DAY = 24 * 60 * 60 * 1000;

function acceptanceStateFile(): string {
  return join(
    homedir(),
    ".openclaw",
    "dashboard",
    "linkedin",
    "acceptance-state.json",
  );
}

// ---------- sent.log aggregation ----------

interface SentLogEntry {
  profileUrl?: string;
  ok?: boolean;
  ts?: string;
  dryRun?: boolean;
}

interface SentEntry {
  profileUrl: string;
  ok: boolean;
  ts: number;
  dryRun: boolean;
}

function loadAllSentEntries(): SentEntry[] {
  const root = campaignsDir();
  if (!existsSync(root)) return [];
  const out: SentEntry[] = [];
  try {
    const slugs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const slug of slugs) {
      const logFile = join(root, slug, "sent.log");
      if (!existsSync(logFile)) continue;
      try {
        const raw = readFileSync(logFile, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line) as SentLogEntry;
            if (!e?.profileUrl) continue;
            const tsMs = e.ts ? Date.parse(e.ts) : NaN;
            if (Number.isNaN(tsMs)) continue;
            out.push({
              profileUrl: e.profileUrl,
              ok: e.ok === true,
              ts: tsMs,
              dryRun: e.dryRun === true,
            });
          } catch {
            /* skip malformed line */
          }
        }
      } catch {
        /* skip unreadable log */
      }
    }
  } catch {
    /* campaigns dir unreadable */
  }
  return out;
}

// ---------- acceptance state ----------

interface AcceptanceTarget {
  lastStatus: "pending" | "accepted" | "withdrawn" | "unknown";
  firstSeenPendingAt?: string;
  acceptedAt?: string;
  lastSeenAt: string;
}

interface AcceptanceState {
  perTarget: Record<string, AcceptanceTarget>;
  pendingDigest: Array<{ slug: string; name: string; profileUrl: string; acceptedAt: string }>;
  lastPollAt?: string;
}

function loadAcceptanceState(): AcceptanceState {
  const file = acceptanceStateFile();
  if (!existsSync(file)) return { perTarget: {}, pendingDigest: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AcceptanceState>;
    return {
      perTarget: parsed.perTarget ?? {},
      pendingDigest: parsed.pendingDigest ?? [],
      lastPollAt: parsed.lastPollAt,
    };
  } catch {
    return { perTarget: {}, pendingDigest: [] };
  }
}

export type LinkedInStats = {
  toHandle: number;
  pending: number;
  sent24h: number;
  acceptRatePct: number;
};

export function linkedinStats(): LinkedInStats {
  const acceptance = loadAcceptanceState();
  const sent = loadAllSentEntries();
  const now = Date.now();

  // "toHandle" = connections accepted but not yet in the digested-sent set
  // (pendingDigest items represent newly-accepted connections that haven't been
  //  replied to yet)
  const toHandle = acceptance.pendingDigest.length;

  // "pending" = invitations still waiting for a response
  const pending = Object.values(acceptance.perTarget).filter(
    (t) => t.lastStatus === "pending",
  ).length;

  // "sent24h" = invitations dispatched in the last 24 h (real sends only)
  const sent24h = sent.filter(
    (s) => !s.dryRun && s.ts >= now - DAY,
  ).length;

  // "acceptRatePct" based on targets resolved in the last 7 days
  // pending entries are still unresolved so we exclude them
  const targets = Object.values(acceptance.perTarget);
  const sevenAgo = now - 7 * DAY;
  const recentResolved = targets.filter((t) => {
    if (t.lastStatus === "pending") return false;
    const seenMs = Date.parse(t.lastSeenAt);
    return Number.isFinite(seenMs) && seenMs >= sevenAgo;
  });
  const acceptedRecent = recentResolved.filter(
    (t) => t.lastStatus === "accepted",
  ).length;
  const acceptRatePct =
    recentResolved.length > 0
      ? Math.round((acceptedRecent / recentResolved.length) * 100)
      : 0;

  return { toHandle, pending, sent24h, acceptRatePct };
}
