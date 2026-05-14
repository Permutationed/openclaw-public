import { ScheduleCell, type ScheduleJob } from "./ScheduleCell";
import { JobChip } from "./JobChip";

export type DayLabel = {
  short: string; // "Mon"
  date: string;  // "Apr 27"
};

export type TimeSlotRow = {
  time: string; // "06:00"
  // 7-tuple of jobs per day, Mon..Sun
  cells: ScheduleJob[][];
};

export type ScheduleWeekProps = {
  days: DayLabel[]; // 7 entries
  rows: TimeSlotRow[];
};

export function ScheduleWeek({ days, rows }: ScheduleWeekProps) {
  return (
    <div className="bg-surface border-2 border-ink shadow-brut overflow-x-auto">
      <div className="min-w-full">
        {/* Header row */}
        <div className="grid grid-cols-[52px_repeat(7,minmax(0,1fr))] border-b-2 border-ink sm:grid-cols-[80px_repeat(7,1fr)]">
          <div className="border-r border-ink p-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink-mute sm:p-2.5 sm:text-[11px]">
            time
          </div>
          {days.map((d, i) => (
            <div
              key={i}
              className="p-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink border-r border-ink last:border-r-0 flex flex-col sm:p-2.5 sm:text-[11px]"
            >
              <span>{d.short}</span>
              <span className="text-ink-mute font-normal normal-case tracking-normal">
                {d.date}
              </span>
            </div>
          ))}
        </div>

        {/* Time rows */}
        {rows.map((row, ri) => (
          <div
            key={ri}
            className="grid grid-cols-[52px_repeat(7,minmax(0,1fr))] border-b border-border-soft last:border-b-0 sm:grid-cols-[80px_repeat(7,1fr)]"
          >
            <div className="border-r border-border-soft p-1.5 font-mono text-[10px] text-ink-soft text-right tabular-nums sm:p-2.5 sm:text-[11px]">
              {row.time}
            </div>
            {row.cells.map((cell, ci) => (
              <ScheduleCell key={ci} jobs={cell} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ScheduleLegend() {
  return (
    <div className="flex flex-wrap gap-3 sm:gap-4.5 mt-3.5 font-mono text-xs items-center">
      <span className="flex items-center gap-2">
        <JobChip name="completed" status="completed" />
        <span className="text-ink-soft uppercase tracking-wider text-[10px]">completed</span>
      </span>
      <span className="flex items-center gap-2">
        <JobChip name="queued" status="queued" />
        <span className="text-ink-soft uppercase tracking-wider text-[10px]">queued</span>
      </span>
      <span className="flex items-center gap-2">
        <JobChip name="failed" status="failed" />
        <span className="text-ink-soft uppercase tracking-wider text-[10px]">failed</span>
      </span>
    </div>
  );
}
