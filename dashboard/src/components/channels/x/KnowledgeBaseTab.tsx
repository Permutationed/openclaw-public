"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Input } from "@/components/ui/primitives";
import type { KbEntry } from "@/lib/x-likes/types";
import { KbCard } from "./KbCard";

interface KbResponse {
  ok: boolean;
  entries?: KbEntry[];
  total?: number;
  error?: string;
}

const KB_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 250;

export function KnowledgeBaseTab() {
  const [included, setIncluded] = useState<KbEntry[]>([]);
  const [excluded, setExcluded] = useState<KbEntry[]>([]);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    "add-url" | "refresh-all" | null
  >(null);
  const reqIdRef = useRef(0);
  // B#13: ref-based AbortController per refresh + alive flag in cleanup.
  // The existing reqIdRef only advanced when the NEXT refresh started, so
  // the final in-flight request on unmount could still commit setState.
  const ctrlRef = useRef<AbortController | null>(null);
  const aliveRef = useRef<boolean>(true);
  // Always-fresh latest debouncedSearch — action handlers (addByUrl,
  // refreshAll, KbCard.onChanged) used to capture the value at render
  // time, so clicking before the debounce fired would refresh with a
  // stale query.
  const searchRef = useRef<string>("");
  searchRef.current = debouncedSearch;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      ctrlRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async (q: string) => {
    if (!aliveRef.current) return;
    setError(null);
    const myReqId = ++reqIdRef.current;
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const buildUrl = (status: "included" | "excluded") => {
      const params = new URLSearchParams();
      params.set("status", status);
      params.set("limit", String(KB_PAGE_SIZE));
      if (q.trim()) params.set("search", q.trim());
      return `/api/x-likes/kb?${params.toString()}`;
    };
    try {
      const [iRes, eRes] = await Promise.all([
        fetch(buildUrl("included"), { signal: ctrl.signal }),
        fetch(buildUrl("excluded"), { signal: ctrl.signal }),
      ]);
      const iJson = (await iRes.json()) as KbResponse;
      const eJson = (await eRes.json()) as KbResponse;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (myReqId !== reqIdRef.current) return;
      if (!iJson.ok) throw new Error(iJson.error ?? "kb (included) failed");
      if (!eJson.ok) throw new Error(eJson.error ?? "kb (excluded) failed");
      setIncluded(iJson.entries ?? []);
      setExcluded(eJson.entries ?? []);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") return;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (myReqId === reqIdRef.current) {
        setError((e as Error).message);
      }
    } finally {
      if (aliveRef.current && !ctrl.signal.aborted && myReqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    aliveRef.current = true;
    void refresh(debouncedSearch);
    return () => {
      aliveRef.current = false;
      // Bump the request id so any in-flight request's commit guard fails.
      reqIdRef.current += 1;
      ctrlRef.current?.abort();
    };
  }, [debouncedSearch, refresh]);

  const entries = useMemo(() => {
    return [...included, ...excluded].sort((a, b) =>
      b.addedAt.localeCompare(a.addedAt),
    );
  }, [included, excluded]);

  async function addByUrl() {
    const url = addUrl.trim();
    if (!url || busyAction) return;
    setBusyAction("add-url");
    setError(null);
    try {
      const res = await fetch("/api/x-likes/kb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "add-by-url", url }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!aliveRef.current) return;
      if (!data.ok) {
        setError(data.error ?? "add failed");
        return;
      }
      setAddUrl("");
      // Read the latest debouncedSearch via ref so a search typed between
      // click and POST-resolve is honored.
      await refresh(searchRef.current);
    } catch (e) {
      if (aliveRef.current) setError((e as Error).message);
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }

  async function refreshAll() {
    if (busyAction) return;
    setBusyAction("refresh-all");
    setError(null);
    try {
      const res = await fetch("/api/x-likes/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "poll-likes" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        result?: { error?: string };
      };
      if (!aliveRef.current) return;
      if (!data.ok) {
        setError(data.error ?? data.result?.error ?? "scrape failed");
        return;
      }
      await refresh(searchRef.current);
    } catch (e) {
      if (aliveRef.current) setError((e as Error).message);
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 border-2 border-ink bg-surface p-3">
        <Input
          data-testid="kb-search"
          aria-label="Search corpus"
          placeholder="search corpus…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-[220px] text-xs"
        />
        <span className="font-mono text-[11px] text-ink-soft">
          {included.length} included · {excluded.length} excluded
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="kb-refresh-all"
            disabled={busyAction === "refresh-all"}
            onClick={refreshAll}
          >
            {busyAction === "refresh-all" ? "Refreshing…" : "Refresh all"}
          </Button>
          <Input
            data-testid="kb-add-url"
            aria-label="Tweet URL to add"
            placeholder="https://x.com/handle/status/…"
            value={addUrl}
            onChange={(e) => setAddUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void addByUrl();
            }}
            className="max-w-[300px] text-xs"
          />
          <Button
            size="sm"
            variant="primary"
            data-testid="kb-add-submit"
            disabled={busyAction === "add-url" || !addUrl.trim()}
            onClick={addByUrl}
          >
            {busyAction === "add-url" ? "Adding…" : "Add"}
          </Button>
        </div>
      </div>

      {error && (
        <div className="border-2 border-err bg-surface-2 p-2 font-mono text-xs text-err">
          {error}
        </div>
      )}

      {loading && entries.length === 0 ? (
        <div className="font-mono text-xs text-ink-soft">Loading…</div>
      ) : entries.length === 0 ? (
        <div className="border-2 border-ink bg-surface-2 p-4 font-mono text-xs text-ink-soft">
          {debouncedSearch.trim()
            ? `No results for "${debouncedSearch}".`
            : "Empty. Tap Refresh all to import your X likes, or add a tweet URL above."}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {entries.map((entry) => (
            <KbCard
              key={entry.id}
              entry={entry}
              onChanged={() => void refresh(searchRef.current)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
