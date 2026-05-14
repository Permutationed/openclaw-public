import { StatsCard, type StatRow } from "./TweetStats";

export type EngageEntry = {
  handle: string;
  action: string;
};

export type EngageQueueProps = {
  mentions?: number;
  entries?: EngageEntry[];
  className?: string;
};

export function EngageQueue({
  mentions = 0,
  entries = [],
  className,
}: EngageQueueProps) {
  const rows: StatRow[] = entries.map((e) => ({
    label: e.handle,
    value: e.action,
  }));
  return (
    <StatsCard
      label={`engage queue · ${mentions} mentions`}
      rows={rows}
      className={className}
    />
  );
}
