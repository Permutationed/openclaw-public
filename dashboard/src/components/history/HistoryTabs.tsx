import Link from "next/link";
import { cn } from "@/lib/utils";

export type HistoryTab = "events" | "transcripts" | "schedule";

// `events` is the default tab and uses the bare `/history` URL — there is no
// `?tab=events` link anywhere, so the back-button history doesn't grow a
// redundant entry when the user clicks the already-active Events tab.
const TABS: { key: HistoryTab; label: string; href: string }[] = [
  { key: "events", label: "Events", href: "/history" },
  { key: "transcripts", label: "Transcripts", href: "/history?tab=transcripts" },
  { key: "schedule", label: "Schedule", href: "/history?tab=schedule" },
];

export function HistoryTabs({ active }: { active: HistoryTab }) {
  return (
    <nav
      aria-label="History views"
      className="flex border-b-2 border-ink bg-surface-2 px-7"
    >
      {TABS.map((t) => {
        const isActive = t.key === active;
        return (
          <Link
            key={t.key}
            href={t.href}
            data-active={isActive ? "true" : undefined}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider border-b-2 -mb-[2px]",
              isActive
                ? "border-ink text-ink"
                : "border-transparent text-ink-mute hover:text-ink",
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
