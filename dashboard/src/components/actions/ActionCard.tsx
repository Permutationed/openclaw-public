"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export type ActionCardData = {
  id: string;
  channel: string;
  time: string;
  subject: string;
  metaLeft?: string;
  metaRight?: React.ReactNode;
  urgent?: boolean;
};

export type ActionCardProps = {
  card: ActionCardData;
  selected?: boolean;
  onSelect?: (id: string) => void;
  urgent?: boolean;
};

export function ActionCard({
  card,
  selected,
  onSelect,
  urgent,
}: ActionCardProps) {
  const isUrgent = urgent ?? card.urgent;
  return (
    <button
      type="button"
      onClick={() => onSelect?.(card.id)}
      data-selected={selected ? "true" : undefined}
      className={cn(
        "w-full text-left bg-surface border-2 border-ink shadow-brut-sm p-2.5 brut-press cursor-pointer",
        isUrgent && "border-l-[6px] border-l-err",
        selected && "shadow-brut-acc",
      )}
    >
      <div className="flex items-center justify-between mb-1">
        <span className="bg-ink text-white font-mono text-[9px] px-1.5 py-0.5 uppercase tracking-wider">
          {card.channel}
        </span>
        <span className="font-mono text-[10px] text-ink-mute">
          {card.time}
        </span>
      </div>
      <div className="text-xs font-semibold leading-snug text-ink">
        {card.subject}
      </div>
      {card.metaLeft || card.metaRight ? (
        <div className="flex justify-between items-center mt-1.5 font-mono text-[10px] text-ink-soft">
          <span>{card.metaLeft ?? ""}</span>
          <span>{card.metaRight ?? null}</span>
        </div>
      ) : null}
    </button>
  );
}
