"use client";
import { Pill } from "@/components/ui/Pill";
import { CategoryItem, type CategoryItemData } from "./CategoryItem";

export type CategoriesProps = {
  categories: CategoryItemData[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  tags?: { label: string; accent?: boolean }[];
};

export function Categories({
  categories,
  selectedId,
  onSelect,
  tags = [],
}: CategoriesProps) {
  return (
    <aside className="border-r-2 border-ink p-3.5 bg-surface overflow-y-auto">
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-2">
        categories
      </div>
      <div>
        {categories.map((c) => (
          <CategoryItem
            key={c.id}
            item={c}
            active={c.id === selectedId}
            onClick={() => onSelect?.(c.id)}
          />
        ))}
      </div>
      {tags.length > 0 ? (
        <>
          <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mt-[18px] mb-2">
            tags
          </div>
          <div className="flex gap-1 flex-wrap">
            {tags.map((t) => (
              <Pill key={t.label} variant={t.accent ? "accent" : "default"}>
                {t.label}
              </Pill>
            ))}
          </div>
        </>
      ) : null}
    </aside>
  );
}
