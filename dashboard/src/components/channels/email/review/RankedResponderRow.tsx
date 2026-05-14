"use client";
import * as React from "react";
import { Pill, type PillProps } from "@/components/ui/Pill";
import { Button } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { CampaignReviewResponder } from "@/lib/email/campaign-review";

type PillVariant = NonNullable<PillProps["variant"]>;

const SCORE_PILL: Record<
  CampaignReviewResponder["score"],
  { label: string; variant: PillVariant }
> = {
  hot: { label: "🔥 Hot", variant: "err" },
  warm: { label: "🌤 Warm", variant: "warn" },
  cold: { label: "❄ Cold", variant: "default" },
};

/**
 * Defensive normalization at the component boundary so a stale cache or
 * an upstream model schema drift can't crash the row. See B#6.
 *
 * - `score`: must be one of "hot" | "warm" | "cold"; anything else
 *   (e.g. "HOT", undefined) collapses to "warm".
 * - `intentTags`: must be an array of strings; anything else (missing
 *   field, scalar, object) collapses to `[]`.
 */
function normalizeResponder(r: CampaignReviewResponder): CampaignReviewResponder {
  const score: CampaignReviewResponder["score"] =
    r.score === "hot" || r.score === "warm" || r.score === "cold"
      ? r.score
      : "warm";
  const intentTags = Array.isArray(r.intentTags)
    ? r.intentTags.filter((t): t is string => typeof t === "string")
    : [];
  return { ...r, score, intentTags };
}

function initials(name: string, email: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  if (parts[0] && parts[0].length >= 2) return parts[0].slice(0, 2).toUpperCase();
  return email.slice(0, 2).toUpperCase();
}

export interface RankedResponderRowProps {
  slug: string;
  responder: CampaignReviewResponder;
  selected: boolean;
  onToggleSelected: () => void;
}

export function RankedResponderRow({
  slug,
  responder: rawResponder,
  selected,
  onToggleSelected,
}: RankedResponderRowProps) {
  const responder = normalizeResponder(rawResponder);
  // SCORE_PILL[normalized score] is always defined after normalizeResponder,
  // but keep a fallback to `warm` for type-narrowing safety.
  const score = SCORE_PILL[responder.score] ?? SCORE_PILL.warm;
  const [drafting, setDrafting] = React.useState(false);

  // The per-row "Draft follow-up" button delegates to the existing
  // /api/email/draft-maker route. For v1 we link to the email page with a
  // query param so the existing DraftMaker surface picks it up — wiring
  // a deeper integration is left for a follow-up phase.
  const handleDraft = React.useCallback(() => {
    if (drafting) return;
    setDrafting(true);
    const u = new URL("/email", window.location.origin);
    u.searchParams.set("tab", "inbox");
    u.searchParams.set("draft_to", responder.email);
    u.searchParams.set("draft_for_campaign", slug);
    window.location.href = u.toString();
  }, [drafting, responder.email, slug]);

  return (
    <div
      className={cn(
        "grid gap-3.5 px-4 py-3.5 border-b-2 border-border-soft last:border-b-0 hover:bg-surface-2",
      )}
      style={{ gridTemplateColumns: "24px 36px 1fr 160px" }}
      data-responder-row
      data-email={responder.email}
      data-score={responder.score}
    >
      <div className="pt-1">
        <input
          type="checkbox"
          aria-label={`Select ${responder.name}`}
          checked={selected}
          onChange={onToggleSelected}
          className="h-4 w-4 border-2 border-ink accent-accent"
          data-responder-checkbox
        />
      </div>
      <div className="h-9 w-9 border-2 border-ink bg-surface-2 flex items-center justify-center font-mono text-xs font-bold tracking-wider">
        {initials(responder.name, responder.email)}
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono text-sm font-bold uppercase tracking-wider truncate">
            {responder.name || responder.email}
          </span>
          <Pill variant={score.variant} data-score-pill>
            {score.label}
          </Pill>
          {responder.themeLabel ? (
            <Pill variant="default" data-theme-tag>
              {responder.themeLabel}
            </Pill>
          ) : null}
          {responder.intentTags.slice(0, 2).map((t) => (
            <Pill key={t} variant="default">
              {t}
            </Pill>
          ))}
        </div>
        {(responder.company || responder.role) ? (
          <div className="mt-1 font-mono text-[10px] uppercase tracking-wider text-ink-mute">
            {[responder.company, responder.role].filter(Boolean).join(" · ")}
          </div>
        ) : null}
        {responder.replyExcerpt ? (
          <div className="mt-2.5 border-l-4 border-ink bg-surface-2 px-3 py-2 text-sm leading-[1.5] text-ink">
            "{responder.replyExcerpt}"
          </div>
        ) : null}
        {responder.rationale ? (
          <div className="mt-2 font-mono text-[11px] uppercase tracking-wider text-ink-soft">
            <strong className="text-ink font-bold">
              Why {responder.score}:
            </strong>{" "}
            {responder.rationale}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5 items-stretch">
        {/* BUG_AUDIT #069 — the View thread button used to console.info
            and do nothing, which felt broken. Until the thread route
            exists (no /email/threads/[id] page today, and the responder
            payload has no threadId), render the button disabled with an
            explanatory title so it's clear the action is unavailable
            rather than silently failing. */}
        <Button
          type="button"
          variant="default"
          size="sm"
          disabled
          title="Thread view not yet available"
          data-testid="view-thread"
        >
          View thread
        </Button>
        <Button
          type="button"
          variant={responder.score === "hot" ? "primary" : "default"}
          size="sm"
          onClick={handleDraft}
          disabled={drafting}
          aria-busy={drafting}
        >
          Draft follow-up
        </Button>
      </div>
    </div>
  );
}
