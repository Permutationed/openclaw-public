"use client";
import * as React from "react";
import { cn } from "@/lib/utils";
import { timeAgo } from "./format";
import type { UIProfileChange } from "./types";

export interface RecentChangesProps {
  changes: UIProfileChange[];
  /** Map of personId → name so we can render "Maya Chen" instead of "p_…". */
  personNames: Record<string, string>;
  loading?: boolean;
}

const SOURCE_VARIANT: Record<
  string,
  string
> = {
  email: "bg-surface text-ink border-ink",
  granola: "bg-info text-white border-info",
  linkedin: "bg-ok text-white border-ok",
  voice: "bg-warn text-ink border-ink",
  qwen: "bg-accent text-accent-fg border-accent",
  hunter: "bg-surface text-ink border-ink",
};

function summarizeChange(c: UIProfileChange, personName: string): React.ReactNode {
  const subject = (
    <strong className="font-bold">{personName || "(unknown)"}</strong>
  );

  // Array-style "added" change: prev empty, next non-empty.
  if (!c.prev && c.next) {
    return (
      <>
        added {c.field} <span className="font-mono">{c.next}</span> for {subject}
      </>
    );
  }
  // Scalar update.
  if (c.prev && c.next) {
    return (
      <>
        updated {subject} {c.field}: <span className="font-mono">{c.prev}</span>{" "}
        → <span className="font-mono">{c.next}</span>
      </>
    );
  }
  // Removal (rare in our pipeline).
  if (c.prev && !c.next) {
    return (
      <>
        removed {c.field} <span className="font-mono">{c.prev}</span> for {subject}
      </>
    );
  }
  return (
    <>
      {c.field} updated for {subject}
    </>
  );
}

export function RecentChanges({
  changes,
  personNames,
  loading,
}: RecentChangesProps) {
  if (loading && changes.length === 0) {
    return (
      <div className="border-t-2 border-ink p-4 font-mono text-[11px] uppercase tracking-[0.08em] text-ink-mute">
        loading recent changes…
      </div>
    );
  }
  if (!loading && changes.length === 0) {
    return (
      <div className="border-t-2 border-ink p-4 font-mono text-[11px] uppercase tracking-[0.08em] text-ink-mute">
        no profile changes yet — Qwen hasn't merged anything for this view
      </div>
    );
  }
  return (
    <div className="border-t-2 border-ink bg-surface-2 p-4">
      <div className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-mute">
        Recent profile changes
      </div>
      <ul className="flex flex-col gap-1.5">
        {changes.map((c) => {
          const variant = SOURCE_VARIANT[c.sourceKind] ?? SOURCE_VARIANT.email;
          const personName = c.personId ? personNames[c.personId] ?? "" : "";
          return (
            <li key={c.id} className="flex items-baseline gap-2 text-xs">
              <span className="w-[110px] shrink-0 font-mono text-[10px] uppercase tracking-[0.06em] text-ink-mute">
                {timeAgo(c.at)}
              </span>
              <span className="text-ink">
                <span
                  className={cn(
                    "mr-1.5 inline-block border-2 px-1 py-0 align-baseline font-mono text-[9px] font-bold uppercase tracking-[0.08em]",
                    variant,
                  )}
                >
                  {c.sourceKind}
                </span>
                {summarizeChange(c, personName)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
