"use client";
import { Pill } from "@/components/ui/Pill";
import { cn } from "@/lib/utils";

export type EmailTabKey = "inbox" | "outbound";

interface EmailTabsNavProps {
  active: EmailTabKey;
  inboxCount: number;
  outboundCount: number;
  onChange: (next: EmailTabKey) => void;
}

const TABS: { key: EmailTabKey; label: string }[] = [
  { key: "inbox", label: "Important Inbox" },
  { key: "outbound", label: "Outbound" },
];

export function EmailTabsNav({
  active,
  inboxCount,
  outboundCount,
  onChange,
}: EmailTabsNavProps) {
  const counts: Record<EmailTabKey, number> = {
    inbox: inboxCount,
    outbound: outboundCount,
  };
  return (
    <div
      role="tablist"
      aria-label="Email views"
      className="flex border-b-2 border-ink bg-surface-2 px-7"
    >
      {TABS.map((t) => {
        const isActive = t.key === active;
        const count = counts[t.key];
        const pillVariant =
          t.key === "inbox" && inboxCount > 0 ? "err" : "default";
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(t.key)}
            className={cn(
              "flex items-center gap-2 px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider border-b-2 -mb-[2px]",
              isActive
                ? "border-ink text-ink"
                : "border-transparent text-ink-mute hover:text-ink",
            )}
          >
            <span>{t.label}</span>
            <Pill variant={pillVariant}>{count}</Pill>
          </button>
        );
      })}
    </div>
  );
}
