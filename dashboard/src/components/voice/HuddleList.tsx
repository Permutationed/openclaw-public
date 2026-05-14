"use client";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { HuddleCard, type HuddleData } from "./HuddleCard";

export type HuddleListProps = {
  huddles: HuddleData[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  todayCount?: number;
};

export function HuddleList({
  huddles,
  selectedId,
  onSelect,
  todayCount,
}: HuddleListProps) {
  return (
    <Panel className="overflow-hidden">
      <PanelHeader
        title="Recent huddles"
        action={
          <span className="font-mono text-[11px] text-ink-soft">
            {todayCount ?? huddles.length} today
          </span>
        }
      />
      <div>
        {huddles.length === 0 ? (
          <div className="px-4 py-6 font-mono text-xs text-ink-mute">
            No huddles recorded yet.
          </div>
        ) : (
          huddles.map((h) => (
            <HuddleCard
              key={h.id}
              huddle={h}
              selected={h.id === selectedId}
              onClick={() => onSelect?.(h.id)}
            />
          ))
        )}
      </div>
    </Panel>
  );
}
