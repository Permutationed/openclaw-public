"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Textarea } from "@/components/ui/primitives";
import type { Draft } from "@/lib/x-likes/types";
import { DraftCard } from "./DraftCard";

interface DraftsResponse {
  ok: boolean;
  drafts?: Draft[];
  error?: string;
}

const CHAR_LIMIT = 280;
const CHAR_WARN_AT = 260;
const RECENT_LIMIT = 5;

export function PostingQueueTab() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [composerText, setComposerText] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"generate" | null>(null);

  // BUG_AUDIT #091 / B#12 — AbortController + mounted guard so unmount or
  // a newer refresh cancels the prior in-flight fetch and prevents
  // setState after the component is gone.
  const ctrlRef = useRef<AbortController | null>(null);
  const aliveRef = useRef<boolean>(true);

  const refresh = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    if (!aliveRef.current) return;
    setError(null);
    try {
      const res = await fetch("/api/x-likes/drafts", { signal: ctrl.signal });
      const data = (await res.json()) as DraftsResponse;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (!data.ok) throw new Error(data.error ?? "drafts list failed");
      setDrafts(Array.isArray(data.drafts) ? data.drafts : []);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") return;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setError((e as Error).message);
    } finally {
      if (aliveRef.current && !ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void refresh();
    return () => {
      aliveRef.current = false;
      ctrlRef.current?.abort();
    };
  }, [refresh]);

  const pending = useMemo(
    () => drafts.filter((d) => d.status === "pending"),
    [drafts],
  );
  const recent = useMemo(
    () =>
      drafts
        .filter((d) => d.status === "sent")
        .slice()
        .sort((a, b) =>
          (b.sentAt ?? b.createdAt).localeCompare(a.sentAt ?? a.createdAt),
        )
        .slice(0, RECENT_LIMIT),
    [drafts],
  );

  async function generate() {
    if (busy) return;
    setBusy("generate");
    setError(null);
    try {
      const res = await fetch("/api/x-likes/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "generate-drafts", force: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        result?: { error?: string };
      };
      if (!aliveRef.current) return;
      if (!data.ok) {
        setError(data.error ?? data.result?.error ?? "generate failed");
        return;
      }
      await refresh();
    } catch (e) {
      if (aliveRef.current) setError((e as Error).message);
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }

  const counterClass =
    composerText.length > CHAR_WARN_AT ? "text-warn" : "text-ink-soft";

  return (
    <section className="flex flex-col gap-3">
      {/* ─── Composer ─── */}
      <div className="flex flex-col gap-2 border-2 border-ink bg-surface p-3">
        <Textarea
          data-testid="composer-textarea"
          aria-label="Compose post"
          rows={3}
          placeholder="Compose a post…"
          value={composerText}
          onChange={(e) => setComposerText(e.target.value)}
          className="text-sm"
        />
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="composer-counter"
            className={`font-mono text-[11px] ${counterClass}`}
          >
            {composerText.length}/{CHAR_LIMIT}
          </span>
          <span className="font-mono text-[11px] text-ink-soft">
            KB-grounded · my voice
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              data-testid="composer-generate"
              disabled={busy === "generate"}
              onClick={generate}
            >
              {busy === "generate" ? "Generating…" : "Generate draft"}
            </Button>
            <Button
              size="sm"
              data-testid="composer-save"
              disabled
              title="not yet wired"
            >
              Save as draft
            </Button>
            <Button
              size="sm"
              data-testid="composer-schedule"
              disabled
              title="not yet wired"
            >
              Schedule post
            </Button>
          </div>
        </div>
      </div>

      {error && (
        <div className="border-2 border-err bg-surface-2 p-2 font-mono text-xs text-err">
          {error}
        </div>
      )}

      {/* ─── Two-column layout: pending (left) | recent (right) ─── */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div
          data-testid="pending-column"
          className="flex flex-col gap-2 border-2 border-ink bg-surface p-3"
        >
          <div className="flex items-center justify-between">
            <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink">
              Pending ({pending.length})
            </h3>
          </div>
          {loading && pending.length === 0 ? (
            <div className="font-mono text-xs text-ink-soft">Loading…</div>
          ) : pending.length === 0 ? (
            <div className="border-2 border-ink bg-surface-2 p-3 font-mono text-xs text-ink-soft">
              No pending drafts. Tap{" "}
              <span className="font-bold">Generate draft</span> above.
            </div>
          ) : (
            pending.map((d) => (
              <DraftCard key={d.id} draft={d} onChanged={() => void refresh()} />
            ))
          )}
        </div>

        <div
          data-testid="recent-column"
          className="flex flex-col gap-2 border-2 border-ink bg-surface p-3"
        >
          <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink">
            Recent posts
          </h3>
          {recent.length === 0 ? (
            <div className="border-2 border-ink bg-surface-2 p-3 font-mono text-xs text-ink-soft">
              No posts yet.
            </div>
          ) : (
            recent.map((d) => (
              <DraftCard key={d.id} draft={d} onChanged={() => void refresh()} />
            ))
          )}
        </div>
      </div>
    </section>
  );
}
