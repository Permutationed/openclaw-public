"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type KpiTrend = "up" | "down" | "flat";

export type KpiCardProps = {
  label: string;
  value: React.ReactNode;
  delta?: string;
  trend?: KpiTrend;
  className?: string;
};

const TREND_ARROW: Record<KpiTrend, string> = {
  up: "▲",
  down: "▼",
  flat: "→",
};

const TREND_COLOR: Record<KpiTrend, string> = {
  up: "text-ok",
  down: "text-err",
  flat: "text-ink-mute",
};

export function KpiCard({
  label,
  value,
  delta,
  trend = "flat",
  className,
}: KpiCardProps) {
  return (
    <div
      data-kpi-card
      className={cn(
        "border-2 border-ink bg-surface shadow-brut p-4 flex flex-col gap-2",
        className,
      )}
    >
      <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-mute">
        {label}
      </div>
      <div className="font-mono text-3xl font-extrabold leading-none text-ink tabular-nums">
        {value}
      </div>
      {delta ? (
        <div
          data-kpi-delta
          className={cn(
            "font-mono text-xs font-bold uppercase tracking-wider tabular-nums",
            TREND_COLOR[trend],
          )}
        >
          <span className="mr-1">{TREND_ARROW[trend]}</span>
          {delta}
        </div>
      ) : null}
    </div>
  );
}
