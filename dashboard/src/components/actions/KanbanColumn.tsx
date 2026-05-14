"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type KanbanColumnTone = "default" | "ok" | "err";

export type KanbanColumnProps = {
  title: string;
  count: number;
  tone?: KanbanColumnTone;
  children?: React.ReactNode;
};

const HEADER_TONE: Record<KanbanColumnTone, string> = {
  default: "bg-ink text-white",
  ok: "bg-ok text-white",
  err: "bg-err text-white",
};

export function KanbanColumn({
  title,
  count,
  tone = "default",
  children,
}: KanbanColumnProps) {
  return (
    <div className="bg-surface-2 border-2 border-ink shadow-brut flex flex-col">
      <div
        className={cn(
          "flex justify-between items-center px-4 py-3 font-mono text-xs font-bold uppercase tracking-[0.12em]",
          HEADER_TONE[tone],
        )}
      >
        <span>{title}</span>
        <span
          className={cn(
            "font-mono text-[11px] px-2 py-0.5",
            tone === "default" ? "bg-accent text-accent-fg" : "bg-ink text-white",
          )}
        >
          {count}
        </span>
      </div>
      <div className="flex flex-col gap-2 p-2.5 min-h-[320px]">
        {children}
      </div>
    </div>
  );
}
