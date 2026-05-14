import * as React from "react";

export type StatRow = {
  label: string;
  value: React.ReactNode;
  accent?: boolean;
};

export type StatsCardProps = {
  label: string;
  rows: StatRow[];
  className?: string;
};

/**
 * Generic stats card used by the X right column. Renders a small uppercase
 * label header and a list of label/value rows separated by hairlines.
 */
export function StatsCard({ label, rows, className }: StatsCardProps) {
  return (
    <div
      className={[
        "bg-surface border-2 border-ink shadow-brut p-[18px]",
        className ?? "",
      ].join(" ")}
    >
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-2">
        {label}
      </div>
      {rows.length === 0 ? (
        <div className="py-2 text-xs font-mono text-ink-mute">
          No local rows recorded.
        </div>
      ) : (
        rows.map((r, i) => (
          <div
            key={i}
            className="flex justify-between py-1.5 text-xs border-b border-border-soft last:border-b-0 text-ink-soft"
          >
            <span>{r.label}</span>
            <span
              className={[
                "font-mono font-bold",
                r.accent ? "text-accent" : "text-ink",
              ].join(" ")}
            >
              {r.value}
            </span>
          </div>
        ))
      )}
    </div>
  );
}

export type TweetStatsProps = {
  account?: string;
  windowLabel?: string;
  rows?: StatRow[];
};

export function TweetStats({
  account = "X",
  windowLabel = "local channel",
  rows = [],
}: TweetStatsProps) {
  return <StatsCard label={`${windowLabel} · ${account}`} rows={rows} />;
}
