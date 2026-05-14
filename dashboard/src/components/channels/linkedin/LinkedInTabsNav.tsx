"use client";
import { cn } from "@/lib/utils";

export type LinkedInTabKey = "campaign" | "outgoing" | "dms";

interface Props {
  active: LinkedInTabKey;
  onChange: (k: LinkedInTabKey) => void;
  outgoingCount: number;
  dmsUnread: number;
}

const TABS: { key: LinkedInTabKey; label: string }[] = [
  { key: "campaign", label: "Start Campaign" },
  { key: "outgoing", label: "Current Outgoing" },
  { key: "dms", label: "DMs" },
];

export function LinkedInTabsNav({
  active,
  onChange,
  outgoingCount,
  dmsUnread,
}: Props) {
  return (
    <nav
      role="tablist"
      aria-label="LinkedIn views"
      className="flex border-b-2 border-ink bg-surface-2 px-7"
    >
      {TABS.map((t) => {
        const isActive = t.key === active;
        const count =
          t.key === "outgoing"
            ? outgoingCount
            : t.key === "dms"
              ? dmsUnread
              : null;
        const showBadge = count !== null && count > 0;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            data-tab={t.key}
            onClick={() => onChange(t.key)}
            className={cn(
              "px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider border-b-2 -mb-[2px] flex items-center gap-2",
              isActive
                ? "border-ink text-ink"
                : "border-transparent text-ink-mute hover:text-ink",
            )}
          >
            {t.label}
            {showBadge && (
              <span
                className={cn(
                  "inline-flex items-center justify-center min-w-[18px] h-4 px-1 text-[10px] border-2 border-ink",
                  t.key === "dms"
                    ? "bg-err text-white"
                    : isActive
                      ? "bg-accent text-white"
                      : "bg-ink text-white",
                )}
              >
                {count}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
