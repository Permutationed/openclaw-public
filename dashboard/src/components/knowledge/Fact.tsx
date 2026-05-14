import { Pill } from "@/components/ui/Pill";

export type FactTag = { label: string; accent?: boolean };

export type FactData = {
  id: string;
  title: string;
  body: string;
  updated: string; // "2026-04-22"
  author: string; // "josh"
  tags: FactTag[];
};

export function Fact({ fact }: { fact: FactData }) {
  return (
    <div className="bg-surface border-2 border-ink shadow-brut-sm p-3 px-3.5 mb-2.5">
      <div className="flex items-baseline justify-between gap-3 mb-1">
        <b className="font-bold text-ink text-sm">{fact.title}</b>
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute whitespace-nowrap">
          updated {fact.updated} · {fact.author}
        </span>
      </div>
      <div className="text-sm leading-relaxed text-ink-soft">{fact.body}</div>
      {fact.tags.length > 0 ? (
        <div className="flex gap-1 flex-wrap mt-2">
          {fact.tags.map((t) => (
            <Pill key={t.label} variant={t.accent ? "accent" : "default"}>
              {t.label}
            </Pill>
          ))}
        </div>
      ) : null}
    </div>
  );
}
