"use client";

import * as React from "react";
import { Button } from "@/components/ui/primitives";

export type RoutingRule = {
  trigger: string;
  when: string;
  target: string;
};

export type RoutingRulesProps = {
  rules?: RoutingRule[];
};

export function RoutingRules({ rules = [] }: RoutingRulesProps) {
  const [notice, setNotice] = React.useState<string | null>(null);
  return (
    <div className="bg-surface border-2 border-ink shadow-brut p-[18px]">
      <h3 className="text-[15px] font-bold text-ink mb-2.5">
        Voice routing rules
      </h3>
      <div>
        {rules.length === 0 ? (
          <div className="py-3 font-mono text-xs text-ink-mute">
            No voice routing rules are configured.
          </div>
        ) : (
          rules.map((r, i) => (
            <div
              key={i}
              className="grid grid-cols-[1fr_auto_auto] gap-2.5 py-2 border-b border-border-soft items-center text-xs last:border-b-0"
            >
              <span className="text-ink">{r.trigger}</span>
              <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute whitespace-nowrap">
                {r.when}
              </span>
              <span className="text-accent font-bold whitespace-nowrap">
                {r.target}
              </span>
            </div>
          ))
        )}
      </div>
      {notice ? (
        <div className="mt-2 font-mono text-xs text-ink-soft">{notice}</div>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        className="mt-2"
        onClick={() => setNotice("Voice routing has no local backend file configured yet, so no rule was written.")}
      >
        + Add rule
      </Button>
    </div>
  );
}
