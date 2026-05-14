"use client";
import * as React from "react";
import type { CampaignReviewNonResponder } from "@/lib/email/campaign-review";

export interface NonResponderSpotlightProps {
  items: CampaignReviewNonResponder[];
}

function fmtFit(score: number): string {
  if (!Number.isFinite(score)) return "—";
  return Math.round(score * 100).toString() + "%";
}

export function NonResponderSpotlight({ items }: NonResponderSpotlightProps) {
  const [open, setOpen] = React.useState(false);
  if (items.length === 0) return null;

  return (
    <section data-non-responders>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full border-2 border-ink bg-surface shadow-brut-sm px-4 py-3 flex items-center justify-between font-mono text-xs uppercase tracking-wider"
        aria-expanded={open}
      >
        <div>
          {open ? "▾" : "▸"} &nbsp;
          <strong className="font-bold">Non-responders worth re-engaging</strong>{" "}
          · top {items.length} high-fit ICPs (AI-ranked)
        </div>
        <span className="text-ink-mute">{open ? "collapse" : "expand"}</span>
      </button>

      {open ? (
        <div className="border-2 border-t-0 border-ink bg-surface">
          {items.map((nr) => (
            <div
              key={nr.email}
              className="px-4 py-3 border-b-2 border-border-soft last:border-b-0"
              data-nr-row
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-sm font-bold uppercase tracking-wider truncate">
                    {nr.name || nr.email}
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-ink-mute">
                    {[nr.company, nr.role].filter(Boolean).join(" · ") || nr.email}
                  </div>
                </div>
                <div className="font-mono text-[10px] uppercase tracking-wider text-ink-soft">
                  Fit {fmtFit(nr.icpFitScore)}
                </div>
              </div>
              {nr.rationale ? (
                <div className="mt-1.5 font-mono text-[11px] uppercase tracking-wider text-ink-soft">
                  {nr.rationale}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
