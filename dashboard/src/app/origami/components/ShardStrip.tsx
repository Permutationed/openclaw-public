"use client";

import * as React from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { Shard } from "@/lib/origami/types";

export function ShardStrip({ shards }: { shards: Shard[] }) {
  if (shards.length === 0) return null;
  const sorted = shards.slice().sort((a, b) => a.idx - b.idx);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shards in flight ({sorted.length})</CardTitle>
        <span className="font-mono text-xs text-ink-mute">
          {sorted.filter((s) => s.status === "done").length}/{sorted.length} complete
        </span>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-2">
          {sorted.map((s) => (
            <div
              key={s.id}
              title={s.lens}
              className={cn(
                "flex items-center gap-2 border-2 border-ink px-2 py-1.5 font-mono text-[11px] uppercase tracking-wider shadow-brut-sm max-w-[260px]",
                s.status === "running" && "bg-accent/10",
                s.status === "done" && "bg-ok/10",
                s.status === "error" && "bg-err/10",
                s.status === "pending" && "bg-surface text-ink-mute",
              )}
            >
              <span className="tabular-nums">#{s.idx}</span>
              <span className="truncate">{s.lens}</span>
              <span className="text-ink-mute">
                {s.status === "done" ? `${s.companiesReturned} co` : s.status}
              </span>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
