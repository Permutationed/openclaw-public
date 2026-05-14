"use client";
import * as React from "react";
import { XTabsNav, type XTabKey } from "./x/XTabsNav";
import { KnowledgeBaseTab } from "./x/KnowledgeBaseTab";
import { PostingQueueTab } from "./x/PostingQueueTab";
import { RepliesTab } from "./x/RepliesTab";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

interface XCountsSnapshot {
  kb: number;
  queue: number;
  replies: number;
}

export function XPageClient() {
  const [tab, setTab] = React.useState<XTabKey>("queue");
  const [counts, setCounts] = React.useState<XCountsSnapshot>({
    kb: 0,
    queue: 0,
    replies: 0,
  });

  // BUG_AUDIT #015 — preserve last-known counts on transient API failure
  // instead of flipping badges to 0. The fetcher throws on any failure so
  // the hook surfaces it via onError; setCounts only runs on a fully
  // successful round of all three endpoints.
  // BUG_AUDIT #016/#084-style migration — onto useAbortablePoll for proper
  // abort, visibility pause, and stale-sequence protection.
  const fetchCounts = React.useCallback(
    async (signal: AbortSignal): Promise<XCountsSnapshot> => {
      const fetchJson = async (url: string) => {
        const r = await fetch(url, { signal, cache: "no-store" });
        if (!r.ok) throw new Error(`${url} → ${r.status}`);
        return (await r.json()) as Record<string, unknown>;
      };
      const [k, d, r] = await Promise.all([
        fetchJson("/api/x-likes/kb?status=included&limit=1"),
        fetchJson("/api/x-likes/drafts"),
        fetchJson("/api/x/replies"),
      ]);
      const kbTotal = typeof k.total === "number" ? k.total : 0;
      const drafts = Array.isArray(d.drafts)
        ? (d.drafts as Array<{ status?: string }>)
        : [];
      const pending = Array.isArray(r.pending)
        ? (r.pending as unknown[])
        : [];
      return {
        kb: kbTotal,
        queue: drafts.filter((x) => x.status === "pending").length,
        replies: pending.length,
      };
    },
    [],
  );

  useAbortablePoll<XCountsSnapshot>({
    fetcher: fetchCounts,
    intervalMs: 8000,
    pauseWhenHidden: true,
    onSuccess: (next) => setCounts(next),
    onError: () => {
      // Intentionally keep last-known counts on transient failures (#015).
    },
  });

  return (
    <div className="bg-surface min-h-full">
      <XTabsNav
        active={tab}
        onChange={setTab}
        kbCount={counts.kb}
        queueCount={counts.queue}
        repliesAwaiting={counts.replies}
      />
      {tab === "kb" && <KnowledgeBaseTab />}
      {tab === "queue" && <PostingQueueTab />}
      {tab === "replies" && <RepliesTab />}
    </div>
  );
}
