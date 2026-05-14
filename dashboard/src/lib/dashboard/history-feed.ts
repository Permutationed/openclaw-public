import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadApprovals } from "@/lib/dashboard/live-data";
import { emailOutboxDir, campaignsDir } from "@/lib/dashboard/paths";

export type HistoryTag =
  | "EMAIL" | "LINKEDIN" | "CODEX" | "CONDUCT" | "FLOW" | "SYSTEM";

export type HistoryEvent = {
  ts: number;
  tag: HistoryTag;
  text: string;
};

export function mergeHistory(
  sources: HistoryEvent[][],
  opts: { limit?: number } = {},
): HistoryEvent[] {
  const limit = opts.limit ?? 25;
  const all = sources.flat();
  all.sort((a, b) => b.ts - a.ts);
  return all.slice(0, limit);
}

// ---------- git ----------

function gitHistoryEvents(limit = 10): HistoryEvent[] {
  try {
    const out = execFileSync(
      "git",
      ["log", "--since=24 hours ago", "-n", String(limit), "--format=%ct|%s"],
      {
        encoding: "utf8",
        timeout: 1500,
        cwd: process.env.OPENCLAW_GIT_REPO ?? process.cwd(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return out.split("\n").filter(Boolean).map((line) => {
      const [ct, ...rest] = line.split("|");
      return {
        ts: Number(ct) * 1000,
        tag: "CODEX",
        text: rest.join("|"),
      } as HistoryEvent;
    });
  } catch {
    return [];
  }
}

// ---------- email ----------

function emailHistoryEvents(limit = 10): HistoryEvent[] {
  const dir = emailOutboxDir();
  if (!existsSync(dir)) return [];
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const path = join(dir, f);
        try {
          const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
          const timestamp = typeof parsed.timestamp === "string" ? parsed.timestamp : null;
          const tsMs = timestamp ? Date.parse(timestamp) : NaN;
          const to = Array.isArray(parsed.to)
            ? (parsed.to as unknown[]).map(String).filter(Boolean)[0]
            : typeof parsed.to === "string"
              ? parsed.to
              : null;
          const subject = typeof parsed.subject === "string" ? parsed.subject : "(no subject)";
          return Number.isNaN(tsMs) ? null : { ts: tsMs, to, subject };
        } catch {
          return null;
        }
      })
      .filter((e): e is { ts: number; to: string | null; subject: string } => e !== null)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
    return files.map((e) => ({
      ts: e.ts,
      tag: "EMAIL" as HistoryTag,
      text: e.to ? `Email to **${e.to}**: ${e.subject}` : `Email sent: ${e.subject}`,
    }));
  } catch {
    return [];
  }
}

// ---------- linkedin ----------

function linkedinHistoryEvents(limit = 10): HistoryEvent[] {
  const root = campaignsDir();
  if (!existsSync(root)) return [];
  try {
    const entries: { ts: number; profileUrl: string; ok: boolean }[] = [];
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
            const e = JSON.parse(line) as Record<string, unknown>;
            if (!e?.profileUrl) continue;
            const tsMs = typeof e.ts === "string" ? Date.parse(e.ts) : NaN;
            if (Number.isNaN(tsMs)) continue;
            if (e.dryRun === true) continue;
            entries.push({
              ts: tsMs,
              profileUrl: String(e.profileUrl),
              ok: e.ok === true,
            });
          } catch {
            /* skip malformed line */
          }
        }
      } catch {
        /* skip unreadable log */
      }
    }
    entries.sort((a, b) => b.ts - a.ts);
    return entries.slice(0, limit).map((e) => {
      const handle = e.profileUrl.split("/in/")[1]?.replace(/\/$/, "") ?? e.profileUrl;
      const status = e.ok ? "invite sent" : "invite failed";
      return {
        ts: e.ts,
        tag: "LINKEDIN" as HistoryTag,
        text: `LinkedIn **${handle}**: ${status}`,
      };
    });
  } catch {
    return [];
  }
}

// ---------- approvals ----------

function approvalHistoryEvents(limit = 10): HistoryEvent[] {
  try {
    const approvals = loadApprovals(limit);
    return approvals.map((a) => {
      const statusLabel =
        a.status === "approved"
          ? "approved"
          : a.status === "denied"
            ? "denied"
            : a.status === "timed_out"
              ? "timed out"
              : "pending";
      const snippet = a.prompt.length > 60 ? a.prompt.slice(0, 57) + "…" : a.prompt;
      return {
        ts: a.createdAt,
        tag: "CONDUCT" as HistoryTag,
        text: `**${a.agent}** approval ${statusLabel}: ${snippet}`,
      };
    });
  } catch {
    return [];
  }
}

// ---------- public loader ----------

export function loadHistory(limit = 25): HistoryEvent[] {
  return mergeHistory(
    [
      gitHistoryEvents(),
      emailHistoryEvents(),
      linkedinHistoryEvents(),
      approvalHistoryEvents(),
    ],
    { limit },
  );
}
