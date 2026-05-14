"use client";
import * as React from "react";
import { Input, Button } from "@/components/ui/primitives";
import { SessionList } from "./SessionList";
import { SessionDetail, type SessionDetailData } from "./SessionDetail";
import type { SessionRowData } from "./SessionRow";
import type { TranscriptTurn } from "./Transcript";

type SessionEventLike = {
  id?: string;
  timestamp?: string;
  actor?: string;
  actionType?: string;
  text?: string;
};

export type SessionsClientProps = {
  sessions: SessionRowData[];
  // detail metadata keyed by session id (for title/started/duration that can
  // be derived on the server). turns are lazy-fetched from /api/sessions?id=.
  detailMeta: Record<string, Omit<SessionDetailData, "turns">>;
  // Optional deep-link target. When set and the id exists in `sessions`,
  // the client opens to that session instead of `sessions[0]`.
  initialSessionId?: string;
};

function timeFromIso(iso: string | undefined): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "—";
  }
}

function eventsToTurns(events: SessionEventLike[]): TranscriptTurn[] {
  return events.map((e) => {
    const role =
      e.actor === "user"
        ? "user"
        : e.actor === "agent" || e.actor === "claude-code" || e.actor === "codex"
          ? "claw"
          : (e.actor ?? "system");
    return {
      time: timeFromIso(e.timestamp),
      role,
      text: e.text ?? "",
    };
  });
}

export function SessionsClient({
  sessions,
  detailMeta,
  initialSessionId,
}: SessionsClientProps) {
  const [query, setQuery] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(() => {
    if (initialSessionId && sessions.some((s) => s.id === initialSessionId)) {
      return initialSessionId;
    }
    return sessions[0]?.id ?? null;
  });
  const [turns, setTurns] = React.useState<TranscriptTurn[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [filterOpen, setFilterOpen] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [rawJson, setRawJson] = React.useState<string | null>(null);

  const visible = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) =>
      [s.id, s.shortId, s.subject, s.channel, s.time, s.meta]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q)),
    );
  }, [query, sessions]);

  React.useEffect(() => {
    if (!selectedId) {
      setTurns([]);
      return;
    }
    // clear `turns` BEFORE the fetch so the memoized `detail`
    // doesn't briefly combine the new session metadata with the previous
    // session's transcript. Otherwise a user clicking between sessions on
    // a slow API can see another session's text under the wrong header.
    setTurns([]);
    let cancelled = false;
    setLoading(true);
    fetch(`/api/sessions?id=${encodeURIComponent(selectedId)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`status ${r.status}`);
        return r.json();
      })
      .then((data: { events?: SessionEventLike[] }) => {
        if (cancelled) return;
        setTurns(eventsToTurns(data.events ?? []));
      })
      .catch(() => {
        if (cancelled) return;
        setTurns([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const detail: SessionDetailData | null = React.useMemo(() => {
    if (!selectedId) return null;
    const meta = detailMeta[selectedId];
    if (!meta) {
      return {
        title: selectedId,
        meta: { id: selectedId },
        turns,
      };
    }
    return { ...meta, turns };
  }, [selectedId, detailMeta, turns]);

  React.useEffect(() => {
    if (!selectedId || visible.some((s) => s.id === selectedId)) return;
    setSelectedId(visible[0]?.id ?? null);
  }, [selectedId, visible]);

  function exportVisible() {
    const blob = new Blob([JSON.stringify(visible, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "openclaw-sessions.json";
    a.click();
    // Defer revocation: a.click() schedules the download asynchronously
    // in some browsers; immediate revoke can drop the file.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setNotice(`Exported ${visible.length} session row(s).`);
  }

  // Mirror selectedId in a ref so the viewRaw async closure can read the
  // CURRENT selection (not the captured one) when its response lands. This
  // is what the existing transcript-loader effect already does via the
  // `cancelled` flag on selectedId change.
  //
  // M14 followup: write the ref in-render rather than in a passive effect.
  // The previous useEffect-based update ran AFTER setSelectedId committed,
  // leaving a same-turn window where the ref still held the old id and a
  // racing async response could mis-commit. Mutating own refs during
  // render is the React-canonical pattern for "latest value" tracking
  // (see https://react.dev/reference/react/useRef#avoiding-recreating-the-ref-contents).
  const selectedIdRef = React.useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;

  async function viewRaw() {
    if (!selectedId) return;
    // M14: capture the id at request start so we can compare it to the
    // currently-selected id when the response lands. Without this, a slow
    // /api/sessions?id=A response that resolves AFTER the user switched to
    // B would render A's JSON in the modal under B's selection.
    const requestedId = selectedId;
    setNotice("Loading raw session JSON...");
    try {
      const r = await fetch(`/api/sessions?id=${encodeURIComponent(requestedId)}`);
      const j = await r.json();
      // Discard if the user has selected a different session in the
      // meantime — raw JSON for the wrong session is worse than no JSON.
      if (selectedIdRef.current !== requestedId) return;
      setRawJson(JSON.stringify(j, null, 2));
      setNotice("Raw session JSON loaded.");
    } catch (err) {
      if (selectedIdRef.current !== requestedId) return;
      setNotice(`Raw load failed: ${(err as Error).message}`);
    }
  }

  // Escape closes the raw-JSON modal — keyboard parity with the other
  // modals in the app (PageModal, ActionRunModal).
  React.useEffect(() => {
    if (!rawJson) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRawJson(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rawJson]);

  function sessionNotice(action: string) {
    if (!selectedId) return;
    setNotice(`${action} prepared for ${selectedId}. No background run was started from this safe review control.`);
  }

  return (
    <div className="bg-surface min-h-full">
      <div className="flex flex-col gap-3 border-b-2 border-ink bg-surface-2 px-7 py-3.5 xl:flex-row xl:items-center xl:justify-between">
        <div className="text-sm text-ink-soft min-w-0">
          workspace / <span className="text-ink font-bold">Sessions</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search sessions, transcripts, IDs…"
            className="min-w-[220px] flex-1 sm:flex-none sm:w-[340px]"
            aria-label="Search sessions"
          />
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((v) => !v)}
          >
            Filter ▾
          </Button>
          <Button variant="primary" size="sm" onClick={exportVisible}>
            Export ↓
          </Button>
        </div>
      </div>
      {filterOpen ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-2 font-mono text-xs text-ink-soft">
          Showing {visible.length} of {sessions.length} session row(s). Search text is the active filter.
        </div>
      ) : null}
      {notice ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-2 font-mono text-xs text-ink-soft">
          {notice}
        </div>
      ) : null}
      <div className="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(280px,380px)_minmax(0,1fr)]">
        <div className="border-r-2 border-ink h-[720px] overflow-hidden min-w-0">
          <SessionList
            sessions={visible}
            selectedId={selectedId}
            onSelect={setSelectedId}
          />
        </div>
        <SessionDetail
          session={detail}
          loading={loading}
          onViewRaw={viewRaw}
          onReplay={() => sessionNotice("Replay")}
          onPromote={() => sessionNotice("Promote-to-memory")}
          onContinue={() => sessionNotice("Reply / continue")}
        />
      </div>
      {rawJson ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setRawJson(null)}
        >
          <div
            className="max-h-[80vh] w-full max-w-3xl overflow-hidden border-2 border-ink bg-surface shadow-brut"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b-2 border-ink px-4 py-2">
              <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                Raw session JSON
              </h3>
              <Button size="sm" variant="ghost" onClick={() => setRawJson(null)}>
                Close
              </Button>
            </div>
            <pre className="max-h-[70vh] overflow-auto p-4 font-mono text-xs text-ink whitespace-pre-wrap break-words">
              {rawJson}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
