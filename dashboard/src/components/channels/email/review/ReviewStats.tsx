"use client";
import * as React from "react";
import { cn } from "@/lib/utils";
import type { CampaignDetail } from "@/lib/email/campaigns";
import type { CampaignReview } from "@/lib/email/campaign-review";

export interface ReviewStatsProps {
  detail: CampaignDetail;
  review: CampaignReview | null;
}

// Stable formatter so SSR vs client renders agree on thousands separators
// regardless of system locale. See B#3 in BUG_AUDIT.
const NUM_FMT = new Intl.NumberFormat("en-US");

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return NUM_FMT.format(n);
}

function fmtPct(pct: number): string {
  if (!Number.isFinite(pct)) return "0.0%";
  return `${pct.toFixed(1)}%`;
}

function medianFirstReplyMs(detail: CampaignDetail): number | null {
  // Compute median of (firstReply.receivedAt - matchingSent.sentAt) per
  // responder. Skip recipients with no sent record.
  if (detail.replies.length === 0 || detail.sentEntries.length === 0) return null;
  const sentByEmail = new Map<string, string>();
  for (const s of detail.sentEntries) {
    if (!sentByEmail.has(s.email.toLowerCase())) {
      sentByEmail.set(s.email.toLowerCase(), s.sentAt);
    }
  }
  const deltas: number[] = [];
  for (const r of detail.replies) {
    const sentAt = sentByEmail.get(r.email.toLowerCase());
    if (!sentAt) continue;
    const ms = Date.parse(r.receivedAt) - Date.parse(sentAt);
    if (Number.isFinite(ms) && ms >= 0) deltas.push(ms);
  }
  if (deltas.length === 0) return null;
  deltas.sort((a, b) => a - b);
  const mid = Math.floor(deltas.length / 2);
  return deltas.length % 2 === 1
    ? deltas[mid]
    : Math.round((deltas[mid - 1] + deltas[mid]) / 2);
}

function fmtDuration(ms: number | null): string {
  if (ms === null) return "—";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return `${hours}h ${mins}m`;
  const days = Math.floor(hours / 24);
  const remHrs = hours % 24;
  return `${days}d ${remHrs}h`;
}

export function ReviewStats({ detail, review }: ReviewStatsProps) {
  const hotCount = review
    ? review.rankedResponders.filter((r) => r.score === "hot").length
    : 0;
  const replyOk = detail.replyRatePct >= 1;
  const median = medianFirstReplyMs(detail);

  return (
    <div className="grid grid-cols-5 border-2 border-ink bg-surface-2" data-review-stats>
      <Stat label="Sent" value={fmtNum(detail.sent)} />
      <Stat label="Replied" value={fmtNum(detail.replied)} />
      <Stat
        label="Reply rate"
        value={fmtPct(detail.replyRatePct)}
        valueClassName={replyOk ? "text-ok" : "text-warn"}
      />
      <Stat label="1st reply (med)" value={fmtDuration(median)} />
      <Stat
        label="🔥 Hot leads"
        value={fmtNum(hotCount)}
        valueClassName="text-accent"
      />
    </div>
  );
}

function Stat({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex flex-col gap-1 px-3 py-2 border-r-2 border-ink last:border-r-0">
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
        {label}
      </span>
      <span
        className={cn(
          "font-mono text-base font-bold tracking-wider",
          valueClassName,
        )}
      >
        {value}
      </span>
    </div>
  );
}
