"use client";
import { cn } from "@/lib/utils";

export type SessionRowData = {
  id: string;
  channel: string;
  shortId: string;
  time: string;
  subject: string;
  meta: string;
};

export type SessionRowProps = {
  session: SessionRowData;
  active: boolean;
  onSelect: (id: string) => void;
};

export function SessionRow({ session, active, onSelect }: SessionRowProps) {
  return (
    <button
      type="button"
      onClick={() => onSelect(session.id)}
      className={cn(
        "w-full text-left px-5 py-3.5 border-b border-border-soft cursor-pointer transition-colors",
        active
          ? "bg-ink text-white"
          : "bg-surface-2 text-ink hover:bg-surface",
      )}
    >
      <div className="flex items-center justify-between mb-1">
        <span
          className={cn(
            "font-mono text-[10px] px-1.5 py-px uppercase tracking-wider",
            active
              ? "bg-white text-ink"
              : "bg-accent text-accent-fg",
          )}
        >
          {session.channel}
        </span>
        <span
          className={cn(
            "font-mono text-[10px]",
            active ? "text-white/60" : "text-ink-mute",
          )}
        >
          {session.shortId} · {session.time}
        </span>
      </div>
      <div
        className={cn(
          "text-[13px] font-semibold leading-snug my-1",
          active ? "text-white" : "text-ink",
        )}
      >
        {session.subject}
      </div>
      <div
        className={cn(
          "font-mono text-[11px]",
          active ? "text-white/70" : "text-ink-soft",
        )}
      >
        {session.meta}
      </div>
    </button>
  );
}
