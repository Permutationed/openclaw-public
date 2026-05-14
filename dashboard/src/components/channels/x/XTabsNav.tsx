"use client";
import { Pill } from "@/components/ui/Pill";
import { cn } from "@/lib/utils";

export type XTabKey = "kb" | "queue" | "replies";

interface XTabsNavProps {
  active: XTabKey;
  kbCount: number;
  queueCount: number;
  repliesAwaiting: number;
  onChange: (next: XTabKey) => void;
}

const TABS: { key: XTabKey; label: string }[] = [
  { key: "kb", label: "Knowledge Base" },
  { key: "queue", label: "Posting Queue" },
  { key: "replies", label: "Replies" },
];

export function XTabsNav({
  active,
  kbCount,
  queueCount,
  repliesAwaiting,
  onChange,
}: XTabsNavProps) {
  const counts: Record<XTabKey, number> = {
    kb: kbCount,
    queue: queueCount,
    replies: repliesAwaiting,
  };
  return (
    <div
      role="tablist"
      aria-label="X views"
      className="flex border-b-2 border-ink bg-surface-2 px-7"
    >
      {TABS.map((t) => {
        const isActive = t.key === active;
        const count = counts[t.key];
        const pillVariant =
          t.key === "replies" && repliesAwaiting > 0 ? "err" : "default";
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
