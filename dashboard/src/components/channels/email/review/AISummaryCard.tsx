"use client";
import * as React from "react";
import type { CampaignReview } from "@/lib/email/campaign-review";

export interface AISummaryCardProps {
  review: CampaignReview;
}

function fmtAgeFrom(generatedAt: string, nowMs: number): string {
  const t = Date.parse(generatedAt);
  if (!Number.isFinite(t)) return "";
  const ms = nowMs - t;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Defers relative-age rendering to the post-mount client tick so SSR and
 * the first client render produce identical markup. Returns an empty
 * placeholder during SSR / first client render — the page already shows
 * the absolute model id and "cached at" line so the gap is invisible to
 * users.
 */
function useRelativeAge(generatedAt: string): string {
  const [age, setAge] = React.useState<string>("");
  React.useEffect(() => {
    setAge(fmtAgeFrom(generatedAt, Date.now()));
    // Re-render every minute so "1m ago" promotes to "2m ago" without a
    // page reload. Cleared on unmount.
    const id = setInterval(() => {
      setAge(fmtAgeFrom(generatedAt, Date.now()));
    }, 60_000);
    return () => clearInterval(id);
  }, [generatedAt]);
  return age;
}

export function AISummaryCard({ review }: AISummaryCardProps) {
  const s = review.executiveSummary;
  const age = useRelativeAge(review.generatedAt);
  if (!s) return null;
  return (
    <section data-ai-summary>
      <div className="mb-3 flex items-baseline gap-3">
        <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
          AI summary
        </h2>
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
          {review.modelId} · cached 24h
        </span>
      </div>

      <div className="border-2 border-ink bg-surface shadow-brut">
        {/* Banner */}
        <div className="bg-accent text-accent-fg border-b-2 border-ink px-4 py-1.5 flex items-center justify-between font-mono text-[11px] font-bold uppercase tracking-wider">
          <span>◇ {review.modelId} · Campaign Review</span>
          <span className="bg-ink text-accent-fg px-2 py-0.5 border-2 border-ink text-[10px]">
            LOCAL · 24/7
          </span>
        </div>

        {/* Body */}
        <div className="px-5 py-4">
          <Section title="What happened">
            <p className="text-[14px] leading-[1.6] text-ink">{s.whatHappened}</p>
          </Section>

          {s.whatWorked.length > 0 ? (
            <Section title="What worked">
              <ArrowList items={s.whatWorked} />
            </Section>
          ) : null}

          {s.topObjections.length > 0 ? (
            <Section title="Top objections clustered from replies">
              <ul className="m-0 p-0 list-none">
                {s.topObjections.map((o, i) => (
                  <li
                    key={`${o.label}-${i}`}
                    className="text-[14px] leading-[1.55] text-ink py-1 pl-[18px] relative"
                  >
                    <span className="absolute left-0 text-accent font-bold">▸</span>
                    <strong className="font-bold">"{o.label}"</strong>
                    {Number.isFinite(o.count) && o.count > 0 ? (
                      <span className="text-ink-mute"> ({o.count} {o.count === 1 ? "reply" : "replies"})</span>
                    ) : null}
                    {o.rationale ? <span> — {o.rationale}</span> : null}
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          {s.recommendedNextSteps.length > 0 ? (
            <Section title="Recommended next steps (this campaign)">
              <ArrowList items={s.recommendedNextSteps} />
            </Section>
          ) : null}

          {s.suggestionsForNextTime.length > 0 ? (
            <SectionNextTime title="Suggestions for next time (next campaign)">
              <NextTimeList items={s.suggestionsForNextTime} />
            </SectionNextTime>
          ) : null}
        </div>

        {/* Meta footer */}
        <div className="border-t-2 border-border-soft px-5 py-2 flex justify-between font-mono text-[10px] uppercase tracking-wider text-ink-mute">
          <span suppressHydrationWarning>
            Refreshed{age ? ` ${age}` : ""} · model {review.modelId}
          </span>
          <span>cached at .ai-review.json</span>
        </div>
      </div>
    </section>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-4 first:mt-0">
      <h4 className="m-0 mb-1.5 font-mono text-[11px] font-bold uppercase tracking-wider text-ink-soft flex items-center gap-2">
        <span className="inline-block h-1.5 w-1.5 bg-accent border border-ink" />
        {title}
      </h4>
      {children}
    </div>
  );
}

function SectionNextTime({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-4">
      <h4
        className="m-0 mb-1.5 -mx-1 px-2 py-1.5 bg-warn border-2 border-ink font-mono text-[11px] font-bold uppercase tracking-wider text-ink flex items-center gap-2"
        data-suggestions-next-time
      >
        <span className="inline-block h-1.5 w-1.5 bg-ink border border-ink" />
        {title}
      </h4>
      {children}
    </div>
  );
}

function ArrowList({ items }: { items: string[] }) {
  return (
    <ul className="m-0 p-0 list-none">
      {items.map((b, i) => (
        <li
          key={i}
          className="text-[14px] leading-[1.55] text-ink py-1 pl-[18px] relative"
        >
          <span className="absolute left-0 text-accent font-bold">▸</span>
          {b}
        </li>
      ))}
    </ul>
  );
}

function NextTimeList({ items }: { items: string[] }) {
  return (
    <ul className="m-0 p-0 list-none">
      {items.map((b, i) => (
        <li
          key={i}
          className="text-[14px] leading-[1.55] text-ink py-1 pl-[18px] relative"
        >
          <span className="absolute left-0 text-ink font-bold">→</span>
          {b}
        </li>
      ))}
    </ul>
  );
}
