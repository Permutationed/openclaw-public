"use client";
import * as React from "react";
import { cn } from "@/lib/utils";
import type { CampaignReview } from "@/lib/email/campaign-review";

export interface ThemeFiltersProps {
  review: CampaignReview;
  /**
   * Either the literal `allValue` (selects all responders) or a stable
   * theme id of the form `theme-<index>`. We avoid using AI-emitted
   * `label` strings as identifiers because the model is allowed to emit
   * duplicate labels (per the surface banner copy) — duplicates collide
   * as React keys and as filter selectors. See B#4 in BUG_AUDIT.
   */
  active: string;
  allValue: string;
  onChange: (themeKey: string) => void;
}

/** Build the stable filter key for a theme at a given index. */
export function themeFilterKey(index: number): string {
  return `theme-${index}`;
}

export function ThemeFilters({ review, active, allValue, onChange }: ThemeFiltersProps) {
  if (review.themes.length === 0 && review.rankedResponders.length === 0) return null;
  const total = review.rankedResponders.length;
  const themeCount = review.themes.length;
  const replyCount = review.replyCountAtGeneration;

  return (
    <section data-themes>
      <div className="mb-3 flex items-baseline gap-3">
        <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
          Themes
        </h2>
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
          AI-clustered per campaign · click to filter
        </span>
      </div>
      <div className="border-2 border-ink bg-surface shadow-brut-sm px-3.5 py-3">
        <div className="mb-2.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink-mute flex items-center gap-2">
          <span className="inline-block h-1.5 w-1.5 bg-accent border border-ink" />
          {review.themes.length > 0 ? (
            <span>
              ◇ {review.modelId} grouped {replyCount} replies into {themeCount} themes — labels are AI-generated, not predefined
            </span>
          ) : (
            <span>AI clustering unavailable — try Refresh AI</span>
          )}
        </div>
        <div className="flex flex-wrap gap-2" data-theme-pills>
          <ThemePill
            active={active === allValue}
            label="All"
            count={total}
            onClick={() => onChange(allValue)}
          />
          {review.themes.map((t, idx) => {
            const key = themeFilterKey(idx);
            return (
              <ThemePill
                key={`${idx}-${t.label}`}
                active={active === key}
                label={t.label}
                count={t.count}
                onClick={() => onChange(key)}
              />
            );
          })}
        </div>
      </div>
    </section>
  );
}

function ThemePill({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "border-2 border-ink shadow-brut-sm px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase tracking-wider transition-transform brut-press",
        active ? "bg-accent text-accent-fg" : "bg-surface-2 text-ink",
      )}
      data-theme-pill
      data-theme-label={label}
      aria-pressed={active}
    >
      {label}
      <span
        className={cn(
          "ml-1.5",
          active ? "text-[#ffd9c8]" : "text-ink-mute",
        )}
      >
        {count}
      </span>
    </button>
  );
}
