"use client";
import * as React from "react";
import Link from "next/link";
import { cn, fmtRelative, shortId } from "@/lib/utils";
import { Button, ScrollArea, Separator } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { KGNode } from "@/lib/types";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

interface SearchResult {
  id: string;
  text: string;
  score: number;
  metadata: Record<string, unknown>;
}

export interface EntityDrawerProps {
  node: KGNode | null;
  onClose: () => void;
}

export function EntityDrawer({ node, onClose }: EntityDrawerProps) {
  const [results, setResults] = React.useState<SearchResult[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  // E1-19: capture the previously-focused element when the drawer opens so
  // we can restore focus to it on close. Falls back to body if the source
  // is no longer in the DOM.
  const previouslyFocusedRef = React.useRef<HTMLElement | null>(null);
  React.useEffect(() => {
    if (node) {
      const active = (typeof document !== "undefined"
        ? document.activeElement
        : null) as HTMLElement | null;
      previouslyFocusedRef.current = active;
    } else {
      const target = previouslyFocusedRef.current;
      if (
        target &&
        typeof document !== "undefined" &&
        document.contains(target) &&
        typeof target.focus === "function"
      ) {
        try {
          target.focus();
        } catch {
          /* ignore */
        }
      }
      previouslyFocusedRef.current = null;
    }
  }, [node]);

  // Reset state synchronously on node changes; the hook handles fetching when
  // a valid label is present. Without this, a node→null transition mid-fetch
  // would hang the spinner.
  const label = node?.label?.trim() ?? "";
  React.useEffect(() => {
    if (!node) {
      setResults([]);
      setErr(null);
      setLoading(false);
      return;
    }
    if (!label) {
      setErr("entity has no label");
      setResults([]);
      setLoading(false);
      return;
    }
    setResults([]);
    setErr(null);
    setLoading(true);
  }, [node, label]);

  useAbortablePoll<SearchResult[] | null>({
    fetcher: async (signal) => {
      if (!node || !label) return null; // early-return: no fetch
      const r = await fetch(
        `/api/kg/search?q=${encodeURIComponent(label)}&limit=20`,
        { signal },
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { results?: SearchResult[] };
      return j.results ?? [];
    },
    deps: [node, label],
    onSuccess: (rs) => {
      if (rs === null) return; // skipped fetch
      setResults(rs);
      setLoading(false);
    },
    onError: (e) => {
      setErr(e.message);
      setLoading(false);
    },
  });

  return (
    <aside
      className={cn(
        "fixed top-0 right-0 h-full w-[360px] z-40 transition-transform duration-300 ease-out",
        "bg-zinc-950 border-l border-zinc-800 shadow-2xl",
        node ? "translate-x-0" : "translate-x-full",
      )}
      role="dialog"
      aria-modal="false"
      aria-label={node ? `Entity: ${node.label}` : "Entity drawer"}
      aria-hidden={!node}
    >
      {node ? (
        <div className="h-full flex flex-col">
          <div className="flex items-start justify-between p-4 pb-2 border-b border-zinc-800">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {node.group ? (
                  <Pill variant="default" className="text-[10px]">
                    {node.group}
                  </Pill>
                ) : null}
                <span className="text-xs text-zinc-500 font-mono">
                  {shortId(node.id)}
                </span>
              </div>
              <h2 className="text-zinc-100 text-base font-semibold mt-1 truncate">
                {node.label}
              </h2>
              <div className="text-xs text-zinc-500 mt-1 flex gap-3">
                <span>{node.episodes ?? 0} episodes</span>
                {node.lastSeen ? (
                  <span>last {fmtRelative(node.lastSeen)}</span>
                ) : null}
              </div>
            </div>
            <Button variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>

          <Separator />

          <ScrollArea className="flex-1 px-4 py-3">
            <h3 className="text-xs uppercase tracking-wider text-zinc-500 mb-2">
              Recent episodes
            </h3>

            {loading ? (
              <div className="text-sm text-zinc-500">Loading…</div>
            ) : err ? (
              <div className="text-sm text-red-400">Error: {err}</div>
            ) : results.length === 0 ? (
              <div className="text-sm text-zinc-500">
                No episodes found for this entity.
              </div>
            ) : (
              <ul className="space-y-3">
                {results.map((r) => {
                  const sid = String(
                    (r.metadata?.sessionId as string | undefined) ?? "",
                  );
                  const ts = String(
                    (r.metadata?.timestamp as string | undefined) ?? "",
                  );
                  return (
                    <li
                      key={r.id}
                      className="rounded-md border border-zinc-800 bg-zinc-900/40 p-3"
                    >
                      <div className="text-sm text-zinc-200 leading-snug whitespace-pre-wrap break-words">
                        {r.text || "(empty)"}
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500">
                        <span>{ts ? fmtRelative(ts) : ""}</span>
                        {sid ? (
                          <Link
                            href={`/history?tab=transcripts&id=${encodeURIComponent(sid)}`}
                            className="text-emerald-400 hover:text-emerald-300"
                          >
                            session {shortId(sid)}
                          </Link>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </ScrollArea>
        </div>
      ) : null}
    </aside>
  );
}

export default EntityDrawer;
