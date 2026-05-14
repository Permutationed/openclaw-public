import { cn } from "@/lib/utils";

export type JobStatus = "completed" | "queued" | "failed";

export type JobChipProps = {
  name: string;
  status: JobStatus;
  className?: string;
};

const STATUS_CLASSES: Record<JobStatus, string> = {
  completed: "bg-accent text-accent-fg",
  queued: "bg-ink text-white",
  failed: "bg-err text-white",
};

export function JobChip({ name, status, className }: JobChipProps) {
  return (
    <div
      data-job-status={status}
      className={cn(
        "font-mono text-[10px] px-1.5 py-0.5 font-semibold cursor-pointer truncate",
        STATUS_CLASSES[status],
        className,
      )}
      title={`${name} · ${status}`}
    >
      {name}
    </div>
  );
}
