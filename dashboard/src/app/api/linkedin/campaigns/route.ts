import { NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ensureBooted } from "@/server/boot";
import { env } from "@/lib/env";
import { listCampaigns } from "@/lib/campaigns/list";
import { readTargets, type TargetRow } from "@/lib/campaigns/targets";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type TargetStatus = "pending" | "dry-run" | "sent" | "error" | "blocked" | "attempted";

interface SentLogEntry {
  profileUrl?: string;
  ok?: boolean;
  note?: string;
  ts?: string;
  dryRun?: boolean;
  aborted?: boolean;
  signal?: string;
}

function normalizeStatus(row: TargetRow): TargetStatus {
  const status = (row.extra.status ?? "").trim().toLowerCase();
  if (!status) return "pending";
  if (status === "dry-run") return "dry-run";
  if (status === "sent" || status === "success") return "sent";
  if (status === "attempted") return "attempted";
  if (status === "error") return "error";
  if (status.startsWith("blocked")) return "blocked";
  return "pending";
}

function latestIso(values: Array<string | undefined | null>): string | null {
  let latest = "";
  for (const value of values) {
    if (!value) continue;
    if (Number.isFinite(Date.parse(value)) && value > latest) latest = value;
  }
  return latest || null;
}

async function readSentLog(dir: string): Promise<SentLogEntry[]> {
  try {
    const raw = await fs.readFile(join(dir, "sent.log"), "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as SentLogEntry;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is SentLogEntry => entry !== null);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path);
    return stat.isFile();
  } catch {
    return false;
  }
}

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  const summaries = await listCampaigns();
  const campaigns = await Promise.all(
    summaries.slice(0, 12).map(async (summary) => {
      const targets = await readTargets(summary.slug);
      const sentLog = await readSentLog(summary.dir);
      const rows = targets.rows.map((row) => {
        const status = normalizeStatus(row);
        return {
          name: row.name,
          profileUrl: row.profile_url,
          email: row.email,
          status,
          rawStatus: row.extra.status ?? "",
          lastAttempt: row.extra.last_attempt ?? null,
          resolvedAt: row.extra.resolved_at ?? null,
          queuedAt: row.extra.queued_at ?? null,
          lastError: row.extra.last_error ?? "",
        };
      });
      const counts = rows.reduce(
        (acc, row) => {
          acc[row.status] += 1;
          return acc;
        },
        {
          pending: 0,
          "dry-run": 0,
          sent: 0,
          error: 0,
          blocked: 0,
          attempted: 0,
        } satisfies Record<TargetStatus, number>,
      );
      const sentEvents = sentLog.filter((entry) => entry.ok && !entry.dryRun && !entry.aborted);
      const failedEvents = sentLog.filter((entry) => entry.ok === false && !entry.dryRun);
      const abortedEvents = sentLog.filter((entry) => entry.aborted);
      const screenshotPath = join(summary.dir, "sent-invitations.png");
      const hasScreenshot = await fileExists(screenshotPath);
      const lastActivityAt = latestIso([
        summary.createdAt,
        ...rows.map((row) => row.lastAttempt),
        ...rows.map((row) => row.resolvedAt),
        ...rows.map((row) => row.queuedAt),
        ...sentLog.map((entry) => entry.ts),
      ]);
      return {
        slug: summary.slug,
        dir: summary.dir,
        createdAt: summary.createdAt,
        lastActivityAt,
        targetCount: summary.targetCount,
        counts,
        rows,
        sentEvents: sentEvents.slice(-10).reverse(),
        failedEvents: failedEvents.slice(-10).reverse(),
        abortedEvents: abortedEvents.slice(-5).reverse(),
        screenshotUrl: hasScreenshot ? `/api/file?path=${encodeURIComponent(screenshotPath)}` : null,
      };
    }),
  );

  campaigns.sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
  return NextResponse.json({
    campaignsDir: env.CAMPAIGNS_DIR,
    campaigns,
  });
});
