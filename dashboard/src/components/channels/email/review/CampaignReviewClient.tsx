"use client";
import * as React from "react";
import type { CampaignDetail } from "@/lib/email/campaigns";
import type { CampaignReview } from "@/lib/email/campaign-review";
import { ReviewHeader } from "./ReviewHeader";
import { ReviewStats } from "./ReviewStats";
import { AISummaryCard } from "./AISummaryCard";
import { ThemeFilters, themeFilterKey } from "./ThemeFilters";
import { BulkActionBar } from "./BulkActionBar";
import { RankedResponderRow } from "./RankedResponderRow";
import { NonResponderSpotlight } from "./NonResponderSpotlight";
import { EmptyState } from "./EmptyState";
import { Card, CardContent, Button } from "@/components/ui/primitives";

const ALL_THEME = "__all__";
const SCORE_GROUPS = [
  { score: "hot", title: "Hot" },
  { score: "warm", title: "Warm" },
  { score: "cold", title: "Cold" },
] as const;

export interface CampaignReviewClientProps {
  slug: string;
  detail: CampaignDetail;
  initialReview: CampaignReview | null;
}

export function CampaignReviewClient({
  slug,
  detail,
  initialReview,
}: CampaignReviewClientProps) {
  const [review, setReview] = React.useState<CampaignReview | null>(initialReview);
  const [refreshing, setRefreshing] = React.useState(false);
  const [activeTheme, setActiveTheme] = React.useState<string>(ALL_THEME);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [actionMsg, setActionMsg] = React.useState<string | null>(null);
  const [actionMsgKind, setActionMsgKind] = React.useState<"ok" | "err">("ok");
  const [actionBusy, setActionBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setRefreshing(true);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/email/campaigns/${slug}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refresh" }),
      });
      if (!res.ok) throw new Error(`refresh failed: ${res.status}`);
      const json = (await res.json()) as CampaignReview;
      setReview(json);
      // B#5: intersect the bulk selection with the new responder list so a
      // refresh that drops/replaces ranked responders doesn't leave stale
      // emails in `selected`. We compare normalized emails to match the
      // RankedResponderRow lookup.
      const liveEmails = new Set(
        (json.rankedResponders ?? []).map((r) => r.email),
      );
      setSelected((cur) => {
        const next = new Set<string>();
        for (const email of cur) {
          if (liveEmails.has(email)) next.add(email);
        }
        return next;
      });
      // Also reset the active theme filter if the picked theme index no
      // longer exists in the new payload — the filter key is index-based
      // (B#4) so stale state can otherwise show "no responders".
      setActiveTheme((cur) => {
        if (cur === ALL_THEME) return cur;
        const idx = cur.startsWith("theme-")
          ? Number.parseInt(cur.slice("theme-".length), 10)
          : NaN;
        const themesLen = json.themes?.length ?? 0;
        return Number.isFinite(idx) && idx >= 0 && idx < themesLen
          ? cur
          : ALL_THEME;
      });
      setActionMsg("AI review refreshed.");
      setActionMsgKind("ok");
    } catch (err) {
      setActionMsg(`Refresh failed: ${(err as Error).message}`);
      setActionMsgKind("err");
    } finally {
      setRefreshing(false);
    }
  }, [slug]);

  const filteredResponders = React.useMemo(() => {
    if (!review) return [];
    if (activeTheme === ALL_THEME) return review.rankedResponders;
    // activeTheme is "theme-<index>" — see ThemeFilters / B#4. We resolve
    // by index so duplicate AI labels can't collide.
    const idx = activeTheme.startsWith("theme-")
      ? Number.parseInt(activeTheme.slice("theme-".length), 10)
      : NaN;
    const theme = Number.isFinite(idx) ? review.themes[idx] : undefined;
    if (!theme) return review.rankedResponders;
    const set = new Set(theme.memberEmails.map((e) => e.toLowerCase()));
    return review.rankedResponders.filter((r) => set.has(r.email.toLowerCase()));
  }, [review, activeTheme]);

  const responderGroups = React.useMemo(
    () =>
      SCORE_GROUPS.map((group) => ({
        ...group,
        responders: filteredResponders.filter((r) => r.score === group.score),
      })),
    [filteredResponders],
  );

  const toggleSelected = React.useCallback((email: string) => {
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  }, []);

  const queueSelected = React.useCallback(async () => {
    if (selected.size === 0) return;
    setActionBusy(true);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/email/campaigns/${slug}/review/leads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emails: Array.from(selected), action: "queue" }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(j.error ?? `${res.status}`);
      }
      const j = (await res.json()) as { queued: number };
      setActionMsg(`Queued ${j.queued} lead${j.queued === 1 ? "" : "s"} for follow-up.`);
      setActionMsgKind("ok");
      setSelected(new Set());
    } catch (err) {
      setActionMsg(`Queue failed: ${(err as Error).message}`);
      setActionMsgKind("err");
    } finally {
      setActionBusy(false);
    }
  }, [slug, selected]);

  const isEmpty = !review || review.rankedResponders.length === 0;
  const isDegraded = review !== null && review.executiveSummary === null && review.replyCountAtGeneration > 0;
  const hotSelected = filteredResponders.filter(
    (r) => selected.has(r.email) && r.score === "hot",
  ).length;

  return (
    <div className="mx-auto max-w-5xl px-6 py-6 flex flex-col gap-5">
      <ReviewHeader
        detail={detail}
        review={review}
        onRefresh={refresh}
        refreshing={refreshing}
      />

      <ReviewStats detail={detail} review={review} />

      {actionMsg ? (
        <div
          role="status"
          className={
            actionMsgKind === "ok"
              ? "border-2 border-ink bg-ok/10 px-3 py-2 font-mono text-xs text-ok"
              : "border-2 border-err bg-err/10 px-3 py-2 font-mono text-xs text-err"
          }
        >
          {actionMsg}
        </div>
      ) : null}

      {isDegraded ? (
        <Card>
          <CardContent>
            <div className="flex items-start justify-between gap-3">
              <p className="font-mono text-xs uppercase tracking-wider text-warn">
                AI ranking unavailable — raw responder list shown. Try
                Refresh AI to retry the model call.
              </p>
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => void refresh()}
                disabled={refreshing}
              >
                {refreshing ? "Refreshing…" : "Refresh AI"}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {isEmpty ? (
        <EmptyState />
      ) : (
        <>
          {review.executiveSummary ? <AISummaryCard review={review} /> : null}

          <ThemeFilters
            review={review}
            active={activeTheme}
            onChange={setActiveTheme}
            allValue={ALL_THEME}
          />

          {selected.size > 0 ? (
            <BulkActionBar
              selectedCount={selected.size}
              hotCount={hotSelected}
              busy={actionBusy}
              onQueue={() => void queueSelected()}
              onClear={() => setSelected(new Set())}
            />
          ) : null}

          <section data-ranked-responders>
            <SectionHeader title="Ranked responders" countLabel={`${filteredResponders.length} · Hot / Warm / Cold`} />
            <div className="flex flex-col gap-4">
              {responderGroups.map((group) => (
                <Card key={group.score} data-score-group={group.score}>
                  <div className="border-b-2 border-ink px-4 py-3">
                    <SectionHeader
                      title={group.title}
                      countLabel={`${group.responders.length} responder${group.responders.length === 1 ? "" : "s"}`}
                    />
                  </div>
                  <CardContent className="p-0">
                    {group.responders.length === 0 ? (
                      <div className="px-4 py-6 font-mono text-xs uppercase tracking-wider text-ink-mute">
                        No {group.title.toLowerCase()} responders match the selected theme.
                      </div>
                    ) : (
                      group.responders.map((r) => (
                        <RankedResponderRow
                          key={r.email}
                          slug={slug}
                          responder={r}
                          selected={selected.has(r.email)}
                          onToggleSelected={() => toggleSelected(r.email)}
                        />
                      ))
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {review.spotlightNonResponders.length > 0 ? (
            <NonResponderSpotlight items={review.spotlightNonResponders} />
          ) : null}

          <div className="flex justify-end pt-1">
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={() => {
                window.location.href = `/api/email/campaigns/${slug}/review/export.csv`;
              }}
            >
              Export ranked CSV ↓
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function SectionHeader({ title, countLabel }: { title: string; countLabel: string }) {
  return (
    <div className="mb-3 flex items-baseline gap-3">
      <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
        {title}
      </h2>
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
        {countLabel}
      </span>
    </div>
  );
}
