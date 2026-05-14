"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type PanelProps = React.HTMLAttributes<HTMLDivElement>;

export function Panel({ className, ...props }: PanelProps) {
  return (
    <div
      className={cn(
        "border-2 border-ink bg-surface shadow-brut-lg",
        className,
      )}
      {...props}
    />
  );
}

export type PanelHeaderProps = {
  title: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
};

export function PanelHeader({ title, action, className }: PanelHeaderProps) {
  return (
    <div
      data-panel-header
      className={cn(
        "flex items-center justify-between border-b-2 border-ink px-4 py-3",
        className,
      )}
    >
      <div className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
        {title}
      </div>
      {action ? <div className="flex items-center gap-2">{action}</div> : null}
    </div>
  );
}
