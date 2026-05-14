"use client";
import { cn } from "@/lib/utils";

export type EmailRowData = {
  id: string;
  from: string;
  time: string;
  subject: string;
  unread?: boolean;
  failed?: boolean;
};

export type EmailRowProps = {
  email: EmailRowData;
  active: boolean;
  onSelect: (id: string) => void;
};

export function EmailRow({ email, active, onSelect }: EmailRowProps) {
  return (
    <button
      type="button"
      onClick={() => onSelect(email.id)}
      className={cn(
        "w-full text-left py-3 px-4 border-b border-border-soft cursor-pointer transition-colors",
        active
          ? "bg-ink text-white theme-c:bg-accent theme-c:text-accent-fg"
          : "bg-surface text-ink hover:bg-surface-2",
      )}
    >
      <div
        className={cn(
          "flex justify-between items-baseline gap-3",
          email.unread && !active ? "font-bold" : "",
        )}
      >
        <span
          className={cn(
            "truncate text-[13px]",
            active
              ? "text-white theme-c:text-accent-fg"
              : email.unread
                ? "text-ink"
                : "text-ink",
          )}
        >
          {email.from}
        </span>
        <span
          className={cn(
            "font-mono text-[10px] shrink-0",
            active
              ? "text-white/60 theme-c:text-accent-fg/70"
              : "text-ink-mute",
          )}
        >
          {email.time}
        </span>
      </div>
      <div
        className={cn(
          "text-xs line-clamp-1 mt-0.5",
          active
            ? "text-white/80 theme-c:text-accent-fg/80"
            : email.unread
              ? "text-ink font-bold"
              : "text-ink-soft",
        )}
      >
        {email.subject}
      </div>
    </button>
  );
}
