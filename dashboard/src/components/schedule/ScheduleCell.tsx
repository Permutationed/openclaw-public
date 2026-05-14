import { cn } from "@/lib/utils";
import { JobChip, type JobStatus } from "./JobChip";

export type ScheduleJob = {
  name: string;
  status: JobStatus;
};

export type ScheduleCellProps = {
  jobs: ScheduleJob[];
  className?: string;
};

export function ScheduleCell({ jobs, className }: ScheduleCellProps) {
  return (
    <div
      className={cn(
        "border-r border-border-soft p-1 min-h-9 relative flex flex-col gap-1",
        className,
      )}
    >
      {jobs.map((j, i) => (
        <JobChip key={`${j.name}-${i}`} name={j.name} status={j.status} />
      ))}
    </div>
  );
}
