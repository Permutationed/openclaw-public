"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Input } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { ReplySuggestion } from "@/lib/x/replies";
import { ReplyCard } from "./ReplyCard";

interface RepliesResponse {
  ok: boolean;
  pending?: ReplySuggestion[];
  awaiting?: number;
  sentToday?: number;
  error?: string;
}

const POLL_MS = 8000;

export function RepliesTab() {
  const [pending, setPending] = useState<ReplySuggestion[]>([]);
  const [awaiting, setAwaiting] = useState(0);
  const [sentToday, setSentToday] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [muteKeyword, setMuteKeyword] = useState("");
  const [busyAction, setBusyAction] = useState<"mute" | "scrape" | null>(null);
  const reqIdRef = useRef(0);
  // B#14: per-cycle AbortController + alive flag — clearInterval alone
  // doesn't cancel the active fetch, so a post-unmount setState was
  // possible. Each refresh aborts the previous in-flight request.
  const ctrlRef = useRef<AbortController | null>(null);
  const aliveRef = useRef<boolean>(true);

  const refresh = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const myReqId = ++reqIdRef.current;
    try {
      const res = await fetch("/api/x/replies", { signal: ctrl.signal });
      const data = (await res.json()) as RepliesResponse;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (myReqId !== reqIdRef.current) return;
      if (!data.ok) throw new Error(data.error ?? "replies list failed");
      setPending(data.pending ?? []);
      setAwaiting(data.awaiting ?? (data.pending?.length ?? 0));
      setSentToday(data.sentToday ?? 0);
      setError(null);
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
    aliveRef.current = true;
    void refresh();
    const t = setInterval(() => {
      void refresh();
    }, POLL_MS);
    return () => {
      aliveRef.current = false;
      reqIdRef.current += 1;
      ctrlRef.current?.abort();
      clearInterval(t);
    };
  }, [refresh]);

  async function muteSubmit() {
    const keyword = muteKeyword.trim();
    if (!keyword || busyAction) return;
    setBusyAction("mute");
    setError(null);
    try {
      const res = await fetch("/api/x/replies", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "mute-keyword", keyword }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!aliveRef.current) return;
      if (!data.ok) {
        setError(data.error ?? "mute failed");
        return;
      }
      setMuteKeyword("");
      await refresh();
    } catch (e) {
      if (aliveRef.current) setError((e as Error).message);
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }

  async function triggerScrape() {
    if (busyAction) return;
    setBusyAction("scrape");
    setError(null);
    try {
      const res = await fetch("/api/x/mentions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "scrape" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!aliveRef.current) return;
      if (!data.ok) {
        setError(data.error ?? "scrape failed");
        return;
      }
      await refresh();
    } catch (e) {
      if (aliveRef.current) setError((e as Error).message);
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 border-2 border-ink bg-surface p-3">
        <Pill variant="info" data-testid="replies-stat-awaiting">
          Awaiting: {awaiting}
        </Pill>
        <Pill variant="default" data-testid="replies-stat-suggested">
          Suggested: {awaiting}
        </Pill>
        <Pill variant="ok" data-testid="replies-stat-sent-today">
          Sent today: {sentToday}
        </Pill>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Input
            data-testid="replies-mute-input"
            aria-label="Mute keyword"
            placeholder="mute keyword…"
            value={muteKeyword}
            onChange={(e) => setMuteKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void muteSubmit();
            }}
            className="max-w-[200px] text-xs"
          />
          <Button
            size="sm"
            variant="default"
            data-testid="replies-mute-submit"
            disabled={busyAction === "mute" || !muteKeyword.trim()}
            onClick={muteSubmit}
          >
            {busyAction === "mute" ? "Muting…" : "Mute keyword"}
          </Button>
          <Button
            size="sm"
            variant="default"
            data-testid="replies-settings"
            disabled
            title="not yet wired"
          >
            Reply settings
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-testid="replies-trigger-scrape"
            disabled={busyAction === "scrape"}
            onClick={triggerScrape}
          >
            {busyAction === "scrape" ? "Scraping…" : "Trigger scrape"}
          </Button>
        </div>
      </div>

      {error && (
        <div className="border-2 border-err bg-surface-2 p-2 font-mono text-xs text-err">
          {error}
        </div>
      )}

      {loading && pending.length === 0 ? (
        <div className="font-mono text-xs text-ink-soft">Loading…</div>
      ) : pending.length === 0 ? (
        <div className="border-2 border-ink bg-surface-2 p-4 font-mono text-xs text-ink-soft">
          No pending suggestions. Tap{" "}
          <span className="font-bold">Trigger scrape</span> above to pull new
          mentions.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {pending.map((s) => (
            <ReplyCard
              key={s.id}
              suggestion={s}
              onChanged={() => void refresh()}
            />
          ))}
        </div>
      )}
    </section>
  );
}
