import { Fact, type FactData } from "./Fact";

export type FactListProps = {
  category: string;
  totalEntries: number;
  facts: FactData[];
};

export function FactList({ category, totalEntries, facts }: FactListProps) {
  return (
    <div className="p-[18px] overflow-y-auto bg-surface">
      <div className="font-mono text-[10px] uppercase tracking-wider text-ink-mute mb-2">
        facts in: {category} · {totalEntries} entries
      </div>
      <div>
        {facts.length === 0 ? (
          <div className="border-2 border-ink bg-surface-2 p-4 font-mono text-xs text-ink-mute">
            No local facts are available for this category.
          </div>
        ) : (
          facts.map((f) => (
            <Fact key={f.id} fact={f} />
          ))
        )}
      </div>
    </div>
  );
}
