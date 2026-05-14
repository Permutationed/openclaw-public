"use client";
import { cn } from "@/lib/utils";

export type CategoryItemData = {
  id: string;
  label: string;
  count: number;
  /** Show count in danger color (e.g. for stale entries). */
  danger?: boolean;
};

export type CategoryItemProps = {
  item: CategoryItemData;
  active?: boolean;
  onClick?: () => void;
};

export function CategoryItem({ item, active, onClick }: CategoryItemProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full justify-between items-center py-2 px-2.5 text-xs cursor-pointer mb-1 transition-colors text-left",
        active
          ? "bg-ink text-white shadow-brut-sm"
          : "bg-transparent text-ink hover:bg-surface-2",
      )}
    >
      <span className="truncate">{item.label}</span>
      <span
        className={cn(
          "font-mono text-[10px] font-bold tabular-nums",
          item.danger && !active ? "text-err" : "",
          active ? "text-white" : "",
        )}
      >
        {item.count}
      </span>
    </button>
  );
}
