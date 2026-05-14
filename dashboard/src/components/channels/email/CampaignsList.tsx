"use client";
import * as React from "react";
import {
  Card,
  CardContent,
  Button,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { CampaignCard } from "./CampaignCard";
import type { CampaignSummary } from "@/lib/email/campaigns";

export interface CampaignsListProps {
  campaigns: CampaignSummary[];
  loading?: boolean;
  error?: string;
  /** Click "+ Start new campaign" → parent switches to builder. */
  onStartNew: () => void;
  /** Click "View thread tree" / "Pause" / etc per-card. */
  onView: (slug: string) => void;
  onPauseToggle: (slug: string, action: "pause" | "resume") => Promise<void>;
  onOpenInOutlook?: (slug: string) => void;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

interface ToolbarStats {
  activeCount: number;
  totalSent30d: number;
  avgReplyRatePct: number;
  best: { name: string; pct: number } | null;
}

function computeStats(campaigns: CampaignSummary[], now: number): ToolbarStats {
  const activeCount = campaigns.filter(
    (c) => c.status === "active" || c.status === "scheduled",
  ).length;
  let totalSent30d = 0;
  for (const c of campaigns) {
    const t = c.lastActivityAt ? Date.parse(c.lastActivityAt) : NaN;
    if (Number.isFinite(t) && now - t <= THIRTY_DAYS_MS) {
      totalSent30d += c.sent;
    }
  }
  const avgReplyRatePct =
    campaigns.length === 0
      ? 0
      : campaigns.reduce((acc, c) => acc + c.replyRatePct, 0) /
        campaigns.length;
  let best: ToolbarStats["best"] = null;
  for (const c of campaigns) {
    if (best === null || c.replyRatePct > best.pct) {
      best = { name: c.name, pct: c.replyRatePct };
    }
  }
  return { activeCount, totalSent30d, avgReplyRatePct, best };
}

function fmtPct(pct: number): string {
  if (!Number.isFinite(pct)) return "0.0%";
  return `${pct.toFixed(1)}%`;
}

export function CampaignsList({
  campaigns,
  loading = false,
  error,
  onStartNew,
  onView,
  onPauseToggle,
  onOpenInOutlook,
}: CampaignsListProps) {
  // BUG_AUDIT #068 — computeStats depends on Date.now() but the memo only
  // re-ran when `campaigns` changed. A long-lived dashboard would freeze
  // the 30-day window at the value it had on first render. Bump a "time
  // bucket" every minute and on visibilitychange (so a returning tab
  // re-renders immediately) and include it in the memo deps so the
  // stats recompute against the current clock.
  const [nowBucket, setNowBucket] = React.useState<number>(() => Date.now());
  React.useEffect(() => {
    function refresh() {
      setNowBucket(Date.now());
    }
    const id = setInterval(refresh, 60_000);
    let onVis: (() => void) | null = null;
    if (typeof document !== "undefined") {
      onVis = () => {
        if (document.visibilityState === "visible") refresh();
      };
      document.addEventListener("visibilitychange", onVis);
    }
    return () => {
      clearInterval(id);
      if (onVis && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVis);
      }
    };
  }, []);
  const stats = React.useMemo(
    () => computeStats(campaigns, nowBucket),
    [campaigns, nowBucket],
  );

  const active = campaigns.filter(
    (c) =>
      c.status === "active" ||
      c.status === "scheduled" ||
      c.status === "paused",
  );
  const past = campaigns.filter((c) => c.status === "completed");

  return (
    <div className="flex flex-col gap-6">
      <Toolbar
        stats={stats}
        onStartNew={onStartNew}
        disableStart={loading}
      />

      {error ? (
        <div
          role="alert"
          className="border-2 border-err bg-err/10 px-3 py-2 font-mono text-xs text-err"
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <p className="font-mono text-xs uppercase tracking-wider text-ink-mute">
          Loading campaigns…
        </p>
      ) : null}

      {!loading && !error && campaigns.length === 0 ? (
        <Card>
          <CardContent>
            <p className="font-mono text-xs uppercase tracking-wider text-ink-mute">
              No campaigns yet. Start your first outbound campaign.
            </p>
          </CardContent>
        </Card>
      ) : null}

      {!loading && active.length > 0 ? (
        <section>
          <SectionHeader title="ACTIVE" count={active.length} />
          <div
            data-active-grid
            className="grid grid-cols-1 gap-4 lg:grid-cols-2"
          >
            {active.map((c) => (
              <CampaignCard
                key={c.slug}
                campaign={c}
                onView={() => onView(c.slug)}
                onPauseToggle={() =>
                  onPauseToggle(
                    c.slug,
                    c.status === "paused" ? "resume" : "pause",
                  )
                }
                onOpenInOutlook={
                  onOpenInOutlook
                    ? () => onOpenInOutlook(c.slug)
                    : undefined
                }
              />
            ))}
          </div>
        </section>
      ) : null}

      {!loading && past.length > 0 ? (
        <section>
          <SectionHeader title="PAST" count={past.length} />
          <Card>
            <CardContent className="p-0">
              <table
                data-past-table
                className="w-full border-collapse font-mono text-xs"
              >
                <thead className="bg-surface-2">
                  <tr className="border-b-2 border-ink">
                    <Th>Campaign</Th>
                    <Th align="right">Sent</Th>
                    <Th align="right">Replied</Th>
                    <Th align="right">Reply rate</Th>
                    <Th align="right">View</Th>
                  </tr>
                </thead>
                <tbody>
                  {past.map((c) => {
                    const replyOk = c.replyRatePct >= 1;
                    return (
                      <tr
                        key={c.slug}
                        className="border-b border-border-soft last:border-b-0"
                      >
                        <Td>
                          <div className="flex flex-col">
                            <span className="font-bold uppercase tracking-wider text-ink">
                              {c.name}
                            </span>
                            <span className="text-[10px] uppercase tracking-wider text-ink-mute">
                              from {c.fromAccount}
                            </span>
                          </div>
                        </Td>
                        <Td align="right">{c.sent.toLocaleString()}</Td>
                        <Td align="right">{c.replied.toLocaleString()}</Td>
                        <Td
                          align="right"
                          data-past-reply-rate
                          data-slug={c.slug}
                          className={cn(
                            "font-bold",
                            replyOk ? "text-ok" : "text-warn",
                          )}
                        >
                          {fmtPct(c.replyRatePct)}
                        </Td>
                        <Td align="right">
                          <Button
                            type="button"
                            variant="default"
                            size="sm"
                            onClick={() => onView(c.slug)}
                          >
                            View
                          </Button>
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </CardContent>
          </Card>
        </section>
      ) : null}
    </div>
  );
}

function Toolbar({
  stats,
  onStartNew,
  disableStart,
}: {
  stats: ToolbarStats;
  onStartNew: () => void;
  disableStart: boolean;
}) {
  return (
    <Card data-toolbar>
      <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <ToolbarStat label="Active" value={String(stats.activeCount)} />
        <ToolbarStat
          label="Total sent (30d)"
          value={stats.totalSent30d.toString()}
        />
        <ToolbarStat
          label="Avg reply rate"
          value={fmtPct(stats.avgReplyRatePct)}
        />
        <ToolbarStat
          label="Best-performing"
          value={
            stats.best ? `${stats.best.name} · ${fmtPct(stats.best.pct)}` : "—"
          }
        />
        <div className="ml-auto">
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={onStartNew}
            disabled={disableStart}
          >
            + Start new campaign
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function ToolbarStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
        {label}
      </span>
      <span className="font-mono text-sm font-bold tracking-wider text-ink">
        {value}
      </span>
    </div>
  );
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <div className="mb-3 flex items-baseline gap-3">
      <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
        {title}
      </h2>
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
        {count}
      </span>
    </div>
  );
}

function Th({
  children,
  align = "left",
}: {
  children: React.ReactNode;
  align?: "left" | "right";
}) {
  return (
    <th
      className={cn(
        "px-3 py-2 font-bold uppercase tracking-wider text-ink",
        align === "right" ? "text-right" : "text-left",
      )}
    >
      {children}
    </th>
  );
}

function Td({
  children,
  align = "left",
  className,
  ...rest
}: React.TdHTMLAttributes<HTMLTableCellElement> & {
  align?: "left" | "right";
}) {
  return (
    <td
      className={cn(
        "px-3 py-2 text-ink",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
      {...rest}
    >
      {children}
    </td>
  );
}
