"use client";
import * as React from "react";
import { fmtRelative } from "@/lib/utils";
import { EventPill } from "@/components/EventPill";
import type { SessionEvent } from "@/lib/types";

export interface SessionTimelineProps {
  events: SessionEvent[];
}

export function SessionTimeline({ events }: SessionTimelineProps) {
  const [openIds, setOpenIds] = React.useState<Set<string>>(new Set());

  const toggle = React.useCallback((id: string) => {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  if (events.length === 0) {
    return (
      <div className="text-sm text-zinc-500 p-4">
        No events yet for this session.
      </div>
    );
  }

  return (
    <ol className="relative pl-4 border-l border-zinc-800 space-y-3">
      {events.map((e, idx) => {
        // Defensive against malformed JSONL lines that produced events
        // without ids — `e.id.slice` would throw and crash the page.
        const safeId = typeof e.id === "string" && e.id.length > 0 ? e.id : `idx-${idx}`;
        const open = openIds.has(safeId);
        return (
          <li key={safeId} className="relative">
            <span className="absolute -left-[7px] top-2 h-2.5 w-2.5 rounded-full bg-emerald-500/80 ring-2 ring-zinc-950" />
            <div className="rounded-md border border-zinc-800 bg-zinc-950/60">
              <button
                type="button"
                onClick={() => toggle(safeId)}
                className="w-full text-left p-3 flex flex-col gap-1.5 hover:bg-zinc-900/40 rounded-md"
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <EventPill actor={e.actor} actionType={e.actionType} />
                  <span className="text-[11px] text-zinc-500">
                    {fmtRelative(e.timestamp)}
                  </span>
                  <span className="text-[11px] text-zinc-600 font-mono ml-auto">
                    {safeId.slice(0, 8)}
                  </span>
                </div>
                <div className="text-sm text-zinc-200 whitespace-pre-wrap break-words leading-snug">
                  {e.text || "(no text)"}
                </div>
              </button>
              {open ? (
                <pre className="text-[11px] text-zinc-400 bg-zinc-950 border-t border-zinc-800 p-3 overflow-x-auto rounded-b-md">
                  {JSON.stringify(e.raw, null, 2)}
                </pre>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default SessionTimeline;
