"use client";
import * as React from "react";
import { cn } from "@/lib/utils";
import type { ClickableKpi } from "@/lib/dashboard/kpi-modes";
import type { KpiTrend } from "@/components/ui/KpiCard";

const TREND_ARROW: Record<KpiTrend, string> = { up: "▲", down: "▼", flat: "→" };
const TREND_COLOR: Record<KpiTrend, string> = {
  up: "text-ok",
  down: "text-err",
  flat: "text-ink-mute",
};

export function KpiCardClickable({
  kpi,
  className,
}: {
  kpi: ClickableKpi;
  className?: string;
}) {
  const [idx, setIdx] = React.useState(0);
  const m = kpi.modes[idx];
  const next = () => setIdx((i) => (i + 1) % kpi.modes.length);

  const cardClass = cn(
    "border-2 border-ink bg-surface shadow-brut p-4 flex flex-col gap-2 text-left",
    "transition-transform duration-75 hover:-translate-x-px hover:-translate-y-px hover:shadow-[5px_5px_0_0_var(--ink)]",
    "active:translate-x-[2px] active:translate-y-[2px] active:shadow-[2px_2px_0_0_var(--ink)]",
    "select-none cursor-pointer",
    className,
  );
  const content = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-mute">
          {m.label}
        </span>
        <span className="font-mono text-[9px] font-bold uppercase tracking-[0.1em] border-2 border-ink px-1.5 bg-ink text-surface">
          {m.mode}
        </span>
      </div>
      <div className="font-mono text-3xl font-extrabold leading-none text-ink tabular-nums">
        {m.value}
      </div>
      {m.delta ? (
        <div
          className={cn(
            "font-mono text-[11px] font-bold uppercase tracking-wider tabular-nums",
            TREND_COLOR[m.trend],
          )}
        >
          <span className="mr-1">{TREND_ARROW[m.trend]}</span>
          {m.delta}
        </div>
      ) : null}
      <div className="flex gap-1 mt-auto pt-1.5">
        {kpi.modes.map((_, i) => (
          <span
            key={i}
            data-testid="kpi-dot"
            data-on={i === idx}
            className={cn(
              "w-2 h-2 border-[1.5px] border-ink",
              i === idx ? "bg-ink" : "bg-surface",
            )}
          />
        ))}
      </div>
    </>
  );

  if (kpi.href) {
    return (
      <a
        href={kpi.href}
        data-kpi-card
        data-kpi-id={kpi.id}
        aria-label={`${m.label} — open`}
        className={cardClass}
      >
        {content}
      </a>
    );
  }

  return (
    <button
      type="button"
      data-kpi-card
      data-kpi-id={kpi.id}
      onClick={next}
      aria-label={`${m.label} — click to cycle`}
      className={cardClass}
    >
      {content}
    </button>
  );
}
