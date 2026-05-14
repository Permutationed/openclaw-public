import * as React from "react";
import { cn } from "@/lib/utils";

export type SettingGroupProps = {
  title: string;
  desc?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
};

/**
 * Brutalist setting group — labeled card with 2px ink border + brut shadow.
 * Houses one or more <SettingRow>s.
 */
export function SettingGroup({
  title,
  desc,
  children,
  className,
}: SettingGroupProps) {
  return (
    <section
      data-setting-group
      className={cn(
        "bg-surface border-2 border-ink shadow-brut p-5 mb-4.5 density-pad-group",
        className,
      )}
    >
      <h3 className="text-lg font-extrabold tracking-tight">{title}</h3>
      {desc ? (
        <div className="text-sm text-ink-soft mb-3.5 mt-1">{desc}</div>
      ) : (
        <div className="mb-3.5" />
      )}
      <div className="setting-rows">{children}</div>
    </section>
  );
}
