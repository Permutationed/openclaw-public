"use client";
import { cn } from "@/lib/utils";

export type SysMeterProps = {
  label: string;
  // E2-7: allow null/undefined to indicate "stat unavailable" so a probe
  // failure can be shown as "—" instead of confidently rendering 0%.
  value: number | null | undefined;
  className?: string;
};

function tone(v: number): string {
  if (v > 80) return "bg-err";
  if (v > 60) return "bg-warn";
  return "bg-ok";
}

export function SysMeter({ label, value, className }: SysMeterProps) {
  const isUnknown = value === null || value === undefined || !Number.isFinite(value);
  const clamped = isUnknown ? 0 : Math.max(0, Math.min(100, value as number));
  return (
    <div data-sys-meter className={cn("flex flex-col gap-1.5", className)}>
      <div className="flex items-center justify-between font-mono text-[10px] font-semibold uppercase tracking-[0.1em]">
        <span className="text-ink-mute">{label}</span>
        <span className="text-ink tabular-nums">{isUnknown ? "—" : `${clamped}%`}</span>
      </div>
      <div className="h-3 border-2 border-ink bg-surface-2">
        <div
          data-meter-fill
          className={cn("h-full", isUnknown ? "bg-surface-2" : tone(clamped))}
          style={{ width: isUnknown ? "0%" : `${clamped}%` }}
        />
      </div>
    </div>
  );
}
