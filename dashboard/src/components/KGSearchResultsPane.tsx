"use client";
import { Button, ScrollArea, Separator } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { GbrainHit } from "@/lib/gbrain";

interface Props {
  query: string;
  hits: GbrainHit[];
  loading: boolean;
  onSelect: (slug: string) => void;
  onClose: () => void;
}

export function KGSearchResultsPane({
  query,
  hits,
  loading,
  onSelect,
  onClose,
}: Props) {
  return (
    <aside className="flex flex-col w-[min(360px,45vw)] min-w-[280px] border-l border-zinc-800 bg-zinc-950/40 min-h-0">
      <div className="flex items-center justify-between p-3 pb-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs uppercase tracking-wider text-zinc-500">
            gbrain results
          </span>
          <Pill variant="default" className="text-[10px]">
            {hits.length}
          </Pill>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      <Separator />
      <ScrollArea className="flex-1 px-3 py-2">
        {loading ? (
          <div className="text-xs text-zinc-500">Searching…</div>
        ) : !query.trim() ? (
          <div className="text-xs text-zinc-500">
            Submit a search to populate gbrain hits.
          </div>
        ) : hits.length === 0 ? (
          <div className="text-xs text-zinc-500">No gbrain matches.</div>
        ) : (
          <ul className="space-y-2">
            {hits.map((h, idx) => (
              // Composite key — gbrain can return multiple chunks per slug
              // (different chunk_id) and a slug-only key drops all but the
              // first (React duplicate-key warning + lost rows).
              <li key={`${h.slug}:${idx}`}>
                <button
                  type="button"
                  onClick={() => onSelect(h.slug)}
                  className="w-full text-left rounded-md border border-zinc-800 bg-zinc-900/40 p-2.5 hover:border-emerald-500/40 hover:bg-emerald-500/5 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="text-xs font-mono text-zinc-300 truncate">
                      {h.slug}
                    </span>
                    <span className="text-[10px] font-mono text-emerald-400 shrink-0">
                      {h.score.toFixed(3)}
                    </span>
                  </div>
                  <div className="mt-1 text-[12px] text-zinc-400 line-clamp-3 whitespace-pre-wrap break-words">
                    {h.snippet}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </ScrollArea>
    </aside>
  );
}
