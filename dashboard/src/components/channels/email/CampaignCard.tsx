"use client";
import * as React from "react";
import { Pill, type PillProps } from "@/components/ui/Pill";
import {
  Card,
  CardHeader,
  CardContent,
  Button,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { CampaignSummary, CampaignStatus } from "@/lib/email/campaigns";

export interface CampaignCardProps {
  campaign: CampaignSummary;
  onView: () => void;
  onPauseToggle: () => Promise<void>;
  onOpenInOutlook?: () => void;
}

type PillVariant = NonNullable<PillProps["variant"]>;

const STATUS_DISPLAY: Record<
  CampaignStatus,
  { label: string; variant: PillVariant }
> = {
  active: { label: "ACTIVE", variant: "ok" },
  scheduled: { label: "SCHEDULED", variant: "info" },
  paused: { label: "PAUSED", variant: "warn" },
  completed: { label: "COMPLETED", variant: "default" },
};

function formatStartedDate(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleDateString();
}

function formatRate(pct: number): string {
  if (!Number.isFinite(pct)) return "0%";
  return `${pct.toFixed(1)}%`;
}

export function CampaignCard({
  campaign,
  onView,
  onPauseToggle,
  onOpenInOutlook,
}: CampaignCardProps) {
  const [busy, setBusy] = React.useState(false);
  const status = STATUS_DISPLAY[campaign.status];
  const replyOk = campaign.replyRatePct >= 1;
  const isPaused = campaign.status === "paused";

  async function handlePauseToggle() {
    if (busy) return;
    setBusy(true);
    try {
      await onPauseToggle();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card data-campaign-card data-campaign-slug={campaign.slug}>
      <CardHeader className="flex-col items-start gap-2">
        <div className="flex w-full items-center gap-3">
          <h3 className="flex-1 font-mono text-sm font-bold uppercase tracking-wider text-ink">
            {campaign.name}
          </h3>
          <Pill data-status-pill variant={status.variant}>
            {status.label}
          </Pill>
        </div>
        <p className="font-mono text-[11px] uppercase tracking-wider text-ink-mute">
          Started {formatStartedDate(campaign.createdAt)} · from{" "}
          {campaign.fromAccount}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-ink">{campaign.aiDescription}</p>
        <div className="grid grid-cols-3 gap-2 border-2 border-ink bg-surface-2">
          <Stat label="Sent" value={campaign.sent.toLocaleString()} />
          <Stat label="Replied" value={campaign.replied.toLocaleString()} />
          <Stat
            label="Reply rate"
            value={formatRate(campaign.replyRatePct)}
            valueClassName={replyOk ? "text-ok" : "text-warn"}
            dataAttr="data-reply-rate-cell"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={onView}
          >
            View thread tree
          </Button>
          {onOpenInOutlook ? (
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={onOpenInOutlook}
            >
              Open in Outlook
            </Button>
          ) : null}
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void handlePauseToggle()}
          >
            {isPaused ? "Resume" : "Pause"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

interface StatProps {
  label: string;
  value: string;
  valueClassName?: string;
  dataAttr?: string;
}

function Stat({ label, value, valueClassName, dataAttr }: StatProps) {
  const dataProps = dataAttr ? { [dataAttr]: "true" } : {};
  return (
    <div
      {...dataProps}
      className={cn(
        "flex flex-col items-start gap-1 px-3 py-2 border-r-2 border-ink last:border-r-0",
        valueClassName,
      )}
    >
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
