"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type DataTableColumn<T> = {
  key: string;
  header: string;
  render?: (row: T) => React.ReactNode;
  align?: "left" | "right";
  className?: string;
};

export type DataTableProps<T> = {
  columns: DataTableColumn<T>[];
  rows: T[];
  className?: string;
};

const TH_CLASS =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-mute bg-surface-2 px-4 py-3 border-b border-border-soft text-left";
const TD_CLASS = "px-4 py-3 text-sm border-b border-border-soft";

export function DataTable<T extends Record<string, unknown>>({
  columns,
  rows,
  className,
}: DataTableProps<T>) {
  return (
    <table data-data-table className={cn("w-full border-collapse", className)}>
      <thead>
        <tr>
          {columns.map((col) => (
            <th
              key={col.key}
              className={cn(
                TH_CLASS,
                col.align === "right" && "text-right",
                col.className,
              )}
            >
              {col.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i} className="hover:bg-surface-2 transition-colors">
            {columns.map((col) => {
              const content = col.render
                ? col.render(row)
                : (row[col.key] as React.ReactNode);
              return (
                <td
                  key={col.key}
                  className={cn(
                    TD_CLASS,
                    col.align === "right" && "text-right tabular-nums",
                    col.className,
                  )}
                >
                  {content}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
