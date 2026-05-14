"use client";
import { cn } from "@/lib/utils";

export type HuddleData = {
  id: string;
  title: string;
  duration: string; // "14:38"
  date: string; // "2026-05-01"
  time: string; // "14:01"
  location: string; // "slack #astraea-leadership"
  speakers: string[];
  active?: boolean;
};

export type HuddleCardProps = {
  huddle: HuddleData;
  selected?: boolean;
  onClick?: () => void;
};

export function HuddleCard({ huddle, selected, onClick }: HuddleCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "block w-full text-left bg-surface border-b border-border-soft px-4 py-3.5 transition-colors",
        "hover:bg-surface-2",
        selected ? "bg-surface-2 border-l-4 border-l-accent" : "border-l-4 border-l-transparent",
      )}
    >
      <div className="flex items-baseline justify-between mb-1">
        <span className="text-[13px] font-bold text-ink truncate pr-2">
          {huddle.title}
        </span>
        <span className="font-mono text-[11px] text-ink-soft tabular-nums shrink-0">
          {huddle.duration}
        </span>
      </div>
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-2">
        {huddle.date} · {huddle.time} · {huddle.location}
      </div>
      <div className="flex gap-1 flex-wrap">
        {huddle.speakers.map((s) => (
          <span
            key={s}
            className="bg-ink text-white px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider"
          >
            {s}
          </span>
        ))}
      </div>
    </button>
  );
}
