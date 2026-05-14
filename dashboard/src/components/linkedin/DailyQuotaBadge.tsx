import { cn } from "@/lib/utils";

export type DailyQuotaBadgeProps = {
  used: number;
  max?: number | null;
  className?: string;
};

export function DailyQuotaBadge({ used, max, className }: DailyQuotaBadgeProps) {
  const hasMax = typeof max === "number" && Number.isFinite(max) && max > 0;
  const atMax = hasMax && used >= max;
  return (
    <span
      className={cn(
        "flex items-center gap-2 font-mono text-xs",
        atMax ? "text-err" : "text-ink-soft",
        className,
      )}
      data-at-max={atMax ? "true" : "false"}
    >
      daily quota:{" "}
      <b className={cn("tabular-nums", atMax ? "text-err" : "text-ink")}>
        {hasMax ? `${used} / ${max}` : `${used} today`}
      </b>{" "}
      connection requests
    </span>
  );
}
