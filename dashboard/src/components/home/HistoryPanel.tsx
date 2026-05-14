import * as React from "react";
import type { HistoryEvent } from "@/lib/dashboard/history-feed";

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function renderText(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(<b key={parts.length}>{m[1]}</b>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function HistoryPanel({ events }: { events: HistoryEvent[] }) {
  return (
    <div className="border-2 border-ink bg-surface shadow-brut">
      <div className="border-b-2 border-ink px-4 py-3 flex items-center justify-between bg-surface-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-[0.12em]">
          history
        </span>
        <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-soft">
          last 24h · all channels
        </span>
      </div>
      <div className="p-4 min-h-[280px]">
        {events.length === 0 ? (
          <div className="font-mono text-xs text-ink-mute">no recent activity</div>
        ) : (
          events.map((e, i) => (
            <div
              key={i}
              className="grid grid-cols-[60px_1fr] sm:grid-cols-[80px_1fr_80px] gap-2 sm:gap-3 py-2.5 border-b border-ink-mute last:border-b-0 items-center"
            >
              <div className="font-mono text-[11px] text-ink-mute tabular-nums">
                {fmtTime(e.ts)}
              </div>
              <div className="text-[13px]">{renderText(e.text)}</div>
              <div className="hidden sm:block font-mono text-[9px] font-bold uppercase tracking-[0.08em] border border-ink px-1.5 py-0.5 justify-self-end">
                {e.tag}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
