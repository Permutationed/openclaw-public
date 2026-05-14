import { StatsCard, type StatRow } from "./TweetStats";

export type ScheduleEntry = {
  when: string;
  what: string;
  accent?: boolean;
};

export type ScheduleQueueProps = {
  entries?: ScheduleEntry[];
  className?: string;
};

export function ScheduleQueue({
  entries = [],
  className,
}: ScheduleQueueProps) {
  const rows: StatRow[] = entries.map((e) => ({
    label: e.when,
    value: e.what,
    accent: e.accent,
  }));
  return <StatsCard label="scheduled queue" rows={rows} className={className} />;
}
