"use client";
import * as React from "react";
import Link from "next/link";
import { Pill } from "@/components/ui/Pill";
import { Button } from "@/components/ui/primitives";
import type { CampaignDetail } from "@/lib/email/campaigns";
import type { CampaignReview } from "@/lib/email/campaign-review";

export interface ReviewHeaderProps {
  detail: CampaignDetail;
  review: CampaignReview | null;
  onRefresh: () => void | Promise<void>;
  refreshing: boolean;
}

// Use a stable locale + UTC timezone so SSR (Node) and the first client
// render produce identical strings regardless of the operator's machine
// timezone or browser locale. See B#2 in BUG_AUDIT.
const RANGE_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

function fmtRange(detail: CampaignDetail, review: CampaignReview | null): string {
  // Prefer the AI-derived range so cached reviews keep stable copy even
  // if a stray late `sent.jsonl` row drifts the bounds. Fall back to
  // detail when review is null/empty.
  const sentEntries = detail.sentEntries;
  if (sentEntries.length === 0) {
    return review ? `${review.rosterCountAtGeneration} recipients` : `${detail.roster.length} recipients`;
  }
  let start = sentEntries[0].sentAt;
  let end = sentEntries[0].sentAt;
  for (const s of sentEntries) {
    if (s.sentAt < start) start = s.sentAt;
    if (s.sentAt > end) end = s.sentAt;
  }
  const fmt = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return RANGE_FMT.format(d);
  };
  if (start === end) return `${fmt(start)}`;
  return `${fmt(start)} – ${fmt(end)}`;
}

export function ReviewHeader({ detail, review, onRefresh, refreshing }: ReviewHeaderProps) {
  return (
    <div className="border-2 border-ink bg-surface shadow-brut px-5 py-4 flex items-start justify-between gap-4">
      <div className="min-w-0">
        <Link
          href="/email"
          className="font-mono text-[11px] uppercase tracking-wider text-ink-soft hover:text-ink"
        >
          ← Outbound
        </Link>
        <h1 className="mt-1 font-sans text-[22px] font-extrabold tracking-tight text-ink flex items-center gap-2 truncate">
          <span className="truncate" data-campaign-name>{detail.name}</span>
          <Pill variant="default">Completed</Pill>
        </h1>
        <p className="mt-1 font-mono text-[10px] uppercase tracking-wider text-ink-mute truncate">
          {fmtRange(detail, review)} · sent from {detail.fromAccount} ·{" "}
          {detail.roster.length} recipients
        </p>
      </div>
      <Button
        type="button"
        variant="default"
        size="sm"
        onClick={() => void onRefresh()}
        disabled={refreshing}
        aria-busy={refreshing}
        data-refresh-ai
      >
        {refreshing ? "Refreshing…" : "↻ Refresh AI"}
      </Button>
    </div>
  );
}
