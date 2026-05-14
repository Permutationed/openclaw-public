"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import type { GbrainStats } from "@/lib/gbrain";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

export function StatsBadge() {
  const [stats, setStats] = React.useState<GbrainStats | null>(null);
  const [err, setErr] = React.useState<string | null>(null);

  useAbortablePoll<GbrainStats>({
    fetcher: async (signal) => {
      const r = await fetch("/api/kg/stats", { signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()) as GbrainStats;
    },
    onSuccess: setStats,
    onError: (e) => setErr(e.message),
  });

  if (err) {
    return (
      <Pill variant="err" className="text-[11px]">
        gbrain unavailable
      </Pill>
    );
  }
  if (!stats) {
    return (
      <Pill variant="default" className="text-[11px]">
        loading…
      </Pill>
    );
  }
  const lagging = stats.embedded < stats.pages;
  return (
    <Pill
      variant={lagging ? "warn" : "default"}
      className="text-[11px] font-mono"
      title={`Pages ${stats.pages} · Chunks ${stats.chunks} · Embedded ${stats.embedded} · Links ${stats.links} · Tags ${stats.tags}`}
    >
      gbrain · {stats.pages}p · {stats.embedded}/{stats.chunks} embed ·{" "}
      {stats.links} links
    </Pill>
  );
}
