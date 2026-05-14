"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Textarea } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { Draft, KbEntry, VoiceSettings } from "@/lib/x-likes/types";

/**
 * VOICE — the X likes → fine-tune-ish → draft → approval pipeline UI.
 *
 * Lives inside the existing /x page below the channel shell. Two stacked
 * panels (DRAFTS, CORPUS) plus a header strip with status + the master
 * VOICE on/off toggle.
 *
 * No router changes — this just renders below XPageClient's existing UI.
 */

interface DraftsResponse {
  ok: boolean;
  drafts?: Draft[];
  error?: string;
}
interface KbResponse {
  ok: boolean;
  entries?: KbEntry[];
  total?: number;
  limit?: number;
  offset?: number;
  error?: string;
}
interface SettingsResponse {
  ok: boolean;
  settings?: VoiceSettings;
  error?: string;
  /** Set when settings.json is corrupt — UI should surface and offer rewrite. */
  settingsCorrupt?: boolean;
}

/** Fetched-page size for the corpus panel. Counts come from `total`. */
const KB_PAGE_SIZE = 100;

const STATUS_GLYPH: Record<Draft["status"], string> = {
  pending: "◯",
  pending_approval: "⏳",
  approved: "▸",
  sent: "✓",
  rejected: "✗",
  error: "!",
};

const STATUS_LABEL: Record<Draft["status"], string> = {
  pending: "pending",
  pending_approval: "awaiting approval",
  approved: "queued",
  sent: "sent",
  rejected: "rejected",
  error: "error",
};

export function VoiceSection() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [kb, setKb] = useState<KbEntry[]>([]);
  const [kbTotal, setKbTotal] = useState(0);
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [settingsCorrupt, setSettingsCorrupt] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyDraft, setBusyDraft] = useState<Record<string, boolean>>({});
  const [busyKb, setBusyKb] = useState<Record<string, boolean>>({});
  const [busyGlobal, setBusyGlobal] = useState<string | null>(null);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [addUrl, setAddUrl] = useState("");
  const [kbSearch, setKbSearch] = useState("");

  // M10: an in-flight refresh's response can land AFTER a fresher refresh
  // has been kicked off (e.g. the user types into the search box rapidly).
  // Abort the prior controller and check signal.aborted before committing
  // any state so a stale corpus list can't replace the newest results.
  const refreshAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      refreshAbortRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    const signal = ctrl.signal;
    try {
      const kbUrl = new URL("/api/x-likes/kb", window.location.origin);
      kbUrl.searchParams.set("status", "included");
      kbUrl.searchParams.set("limit", String(KB_PAGE_SIZE));
      if (kbSearch.trim()) kbUrl.searchParams.set("search", kbSearch.trim());
      const [d, k, s] = await Promise.all([
        fetch("/api/x-likes/drafts", { signal }),
        fetch(kbUrl.toString(), { signal }),
        fetch("/api/x-likes/settings", { signal }),
      ]);
      const dj = (await d.json()) as DraftsResponse;
      const kj = (await k.json()) as KbResponse;
      const sj = (await s.json()) as SettingsResponse;
      // Guard every commit on signal.aborted so a stale response that
      // resolved after a newer refresh kicked off can't overwrite state.
      if (signal.aborted) return;
      if (!dj.ok) throw new Error(dj.error ?? "drafts list failed");
      if (!kj.ok) throw new Error(kj.error ?? "kb list failed");
      // settings can return ok:false with settingsCorrupt — surface but
      // don't throw so the rest of the panel still renders.
      if (!sj.ok) {
        if (sj.settingsCorrupt) {
          setSettingsCorrupt(true);
          setSettings(null);
        } else {
          throw new Error(sj.error ?? "settings load failed");
        }
      } else {
        setSettingsCorrupt(false);
        setSettings(sj.settings ?? null);
      }
      setDrafts(dj.drafts ?? []);
      setKb(kj.entries ?? []);
      setKbTotal(kj.total ?? kj.entries?.length ?? 0);
    } catch (e) {
      // Silently swallow aborts — they're intentional cancellations from a
      // newer refresh; surfacing them as an error confuses the user.
      if ((e as { name?: string })?.name === "AbortError") return;
      if (signal.aborted) return;
      setError((e as Error).message);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [kbSearch]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Treat corrupt settings as disabled so the action buttons grey out and
  // the user is forced to flip the toggle (which rewrites the file) before
  // posting. The default-true fallback only applies when
  // settings is null AND the file is healthy (legitimate first-run).
  const enabled = settingsCorrupt ? false : settings?.enabled ?? true;
  const pendingCount = useMemo(
    () => drafts.filter((d) => d.status === "pending").length,
    [drafts],
  );
  // Total comes from the server (whole filtered set); kb.length is just the
  // current page. Show total in the UI so the user knows the real corpus size.
  const corpusCount = kbTotal;

  async function draftAction(
    id: string,
    action: "approve" | "edit-and-approve" | "reject",
    editedText?: string,
  ) {
    setBusyDraft((b) => ({ ...b, [id]: true }));
    try {
      const res = await fetch("/api/x-likes/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action, editedText }),
      });
      const data = await res.json();
      // Refresh on every outcome (success OR failure). Both approve and
      // edit-and-approve can leave the server in `error` status that the
      // UI must reflect, so we always pull the latest state before
      // surfacing the message (fixes A5-16).
      if (!data.ok) {
        setError(data.outcome?.message ?? data.error ?? "action failed");
      }
      setEditing((e) => {
        const next = { ...e };
        delete next[id];
        return next;
      });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyDraft((b) => ({ ...b, [id]: false }));
    }
  }

  async function kbAction(action: "exclude" | "reinclude", id: string) {
    setBusyKb((b) => ({ ...b, [id]: true }));
    try {
      const res = await fetch("/api/x-likes/kb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? "kb action failed");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyKb((b) => ({ ...b, [id]: false }));
    }
  }

  async function addByUrl() {
    if (!addUrl.trim()) return;
    setBusyGlobal("add-url");
    try {
      const res = await fetch("/api/x-likes/kb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "add-by-url", url: addUrl.trim() }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? "add failed");
      setAddUrl("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyGlobal(null);
    }
  }

  async function toggleVoice() {
    setBusyGlobal("toggle");
    try {
      const res = await fetch("/api/x-likes/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !enabled }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? "toggle failed");
      setSettings(data.settings);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyGlobal(null);
    }
  }

  async function runFlow(action: "poll-likes" | "generate-drafts") {
    setBusyGlobal(action);
    try {
      const res = await fetch("/api/x-likes/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          ...(action === "generate-drafts" ? { force: true } : {}),
        }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error ?? data.result?.error ?? "run failed");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyGlobal(null);
    }
  }

  return (
    <section className="border-2 border-ink bg-surface p-4 shadow-brut">
      {/* ─── Header strip ─── */}
      <header className="mb-4 flex flex-wrap items-center gap-3">
        <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
          Voice
        </h2>
        <Pill variant={enabled ? "ok" : "default"}>
          {enabled ? "on" : "off"}
        </Pill>
        <span className="font-mono text-[11px] text-ink-soft">
          {corpusCount} in corpus · {pendingCount} pending
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={busyGlobal === "poll-likes"}
            onClick={() => runFlow("poll-likes")}
          >
            {busyGlobal === "poll-likes" ? "Scraping…" : "Scrape likes"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!enabled || busyGlobal === "generate-drafts"}
            onClick={() => runFlow("generate-drafts")}
          >
            {busyGlobal === "generate-drafts" ? "Generating…" : "Generate now"}
          </Button>
          <Button
            size="sm"
            variant={enabled ? "default" : "primary"}
            disabled={busyGlobal === "toggle"}
            onClick={toggleVoice}
          >
            {enabled ? "Turn off" : "Turn on"}
          </Button>
          <Button size="sm" variant="ghost" onClick={refresh}>
            Refresh
          </Button>
        </div>
      </header>

      {error && (
        <div className="mb-3 border-2 border-err bg-surface-2 p-2 text-sm text-err">
          {error}
        </div>
      )}

      {settingsCorrupt && (
        <div className="mb-3 border-2 border-err bg-surface-2 p-2 text-sm text-ink">
          <b>VOICE settings file is corrupt.</b> Generation is paused until
          you flip the toggle (this rewrites <code>settings.json</code>).
          Until then, approve / edit / generate are blocked.
        </div>
      )}

      {loading && (
        <div className="font-mono text-xs text-ink-soft">Loading…</div>
      )}

      {/* ─── DRAFTS panel ─── */}
      <div className="mb-4 border-2 border-ink bg-surface-2">
        <div className="border-b-2 border-ink px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-ink">
          Drafts
        </div>
        <div className="divide-y-2 divide-ink">
          {!loading && drafts.length === 0 && (
            <div className="p-3 font-mono text-xs text-ink-soft">
              No drafts yet. Add tweets to the corpus, then tap{" "}
              <span className="font-bold">Generate now</span>.
            </div>
          )}
          {drafts.map((d) => (
            <DraftRow
              key={d.id}
              draft={d}
              busy={!!busyDraft[d.id]}
              voiceEnabled={enabled}
              isEditing={editing[d.id] !== undefined}
              editedText={editing[d.id] ?? d.text}
              onEditStart={() =>
                setEditing((e) => ({ ...e, [d.id]: d.text }))
              }
              onEditChange={(text) =>
                setEditing((e) => ({ ...e, [d.id]: text }))
              }
              onEditCancel={() =>
                setEditing((e) => {
                  const next = { ...e };
                  delete next[d.id];
                  return next;
                })
              }
              onApprove={() => draftAction(d.id, "approve")}
              onEditAndApprove={() =>
                draftAction(d.id, "edit-and-approve", editing[d.id])
              }
              onReject={() => draftAction(d.id, "reject")}
            />
          ))}
        </div>
      </div>

      {/* ─── CORPUS panel ─── */}
      <div className="border-2 border-ink bg-surface-2">
        <div className="flex flex-wrap items-center gap-2 border-b-2 border-ink px-3 py-2">
          <span className="font-mono text-[11px] uppercase tracking-wider text-ink">
            Corpus
          </span>
          <span className="font-mono text-[11px] text-ink-soft">
            showing {kb.length} of {corpusCount} included
          </span>
          <Input
            placeholder="search corpus…"
            value={kbSearch}
            onChange={(e) => setKbSearch(e.target.value)}
            className="ml-2 max-w-[180px] text-xs"
          />
          <div className="ml-auto flex w-full max-w-md gap-1">
            <Input
              placeholder="https://x.com/handle/status/…"
              value={addUrl}
              onChange={(e) => setAddUrl(e.target.value)}
              className="text-xs"
              onKeyDown={(e) => {
                if (e.key === "Enter") void addByUrl();
              }}
            />
            <Button
              size="sm"
              disabled={busyGlobal === "add-url" || !addUrl.trim()}
              onClick={addByUrl}
            >
              {busyGlobal === "add-url" ? "…" : "Add"}
            </Button>
          </div>
        </div>
        <div className="max-h-96 divide-y-2 divide-ink overflow-y-auto">
          {!loading && kb.length === 0 && (
            <div className="p-3 font-mono text-xs text-ink-soft">
              {kbSearch.trim()
                ? `No results for "${kbSearch}".`
                : "Empty. Tap "}
              {!kbSearch.trim() && (
                <>
                  <span className="font-bold">Scrape likes</span> to import
                  everything you've liked, or add a tweet URL above.
                </>
              )}
            </div>
          )}
          {kb.map((entry) => (
            <KbRow
              key={entry.id}
              entry={entry}
              busy={!!busyKb[entry.id]}
              onToggle={() =>
                kbAction(
                  entry.status === "included" ? "exclude" : "reinclude",
                  entry.id,
                )
              }
            />
          ))}
          {kb.length > 0 && kb.length < corpusCount && (
            <div className="p-2 text-center font-mono text-[11px] text-ink-soft">
              {corpusCount - kb.length} more entries — narrow with search above
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

interface DraftRowProps {
  draft: Draft;
  busy: boolean;
  voiceEnabled: boolean;
  isEditing: boolean;
  editedText: string;
  onEditStart: () => void;
  onEditChange: (text: string) => void;
  onEditCancel: () => void;
  onApprove: () => void;
  onEditAndApprove: () => void;
  onReject: () => void;
}

function DraftRow(props: DraftRowProps) {
  const { draft: d, busy, voiceEnabled } = props;
  const glyph = STATUS_GLYPH[d.status];
  const isPending = d.status === "pending";
  const isCollapsed =
    d.status === "approved" ||
    d.status === "sent" ||
    d.status === "rejected" ||
    d.status === "error";

  if (isCollapsed) {
    const ts = formatTimestamp(d);
    const tone =
      d.status === "sent"
        ? "text-ink"
        : d.status === "error"
          ? "text-err"
          : "text-ink-soft";
    const display = d.editedText ?? d.text;
    return (
      <div className={`flex items-baseline gap-2 px-3 py-2 text-sm ${tone}`}>
        <span className="font-mono text-xs">{glyph}</span>
        <span className="line-clamp-1 flex-1">{truncate(display, 100)}</span>
        <span className="ml-auto whitespace-nowrap font-mono text-[11px] text-ink-soft">
          {STATUS_LABEL[d.status]} {ts}
        </span>
        {d.errorMessage && (
          <span className="ml-2 max-w-xs truncate font-mono text-[10px] text-err">
            {d.errorMessage}
          </span>
        )}
      </div>
    );
  }

  // pending row
  if (props.isEditing) {
    return (
      <div className="space-y-2 px-3 py-2">
        <Textarea
          rows={3}
          value={props.editedText}
          onChange={(e) => props.onEditChange(e.target.value)}
          className="text-sm"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !voiceEnabled || !props.editedText.trim()}
            onClick={props.onEditAndApprove}
          >
            Post edited
          </Button>
          <Button size="sm" variant="ghost" onClick={props.onEditCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2 px-3 py-2 text-sm">
      <span className="font-mono text-xs leading-6 text-ink-soft">{glyph}</span>
      <div className="flex-1 whitespace-pre-wrap break-words text-ink">
        {d.text}
      </div>
      {isPending && (
        <div className="ml-2 flex shrink-0 gap-1">
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !voiceEnabled}
            onClick={props.onApprove}
            title={voiceEnabled ? "Post as-is" : "VOICE is off"}
          >
            Post
          </Button>
          <Button
            size="sm"
            disabled={busy || !voiceEnabled}
            onClick={props.onEditStart}
          >
            Edit
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={props.onReject}
            title="Reject"
          >
            ✕
          </Button>
        </div>
      )}
    </div>
  );
}

interface KbRowProps {
  entry: KbEntry;
  busy: boolean;
  onToggle: () => void;
}

function KbRow({ entry, busy, onToggle }: KbRowProps) {
  const isExcluded = entry.status === "excluded";
  return (
    <div
      className={`flex items-start gap-2 px-3 py-2 text-sm ${
        isExcluded ? "opacity-50" : ""
      }`}
    >
      <span className="w-32 shrink-0 truncate font-mono text-[11px] font-bold text-ink-soft">
        @{entry.authorHandle}
      </span>
      <div className="flex-1 whitespace-pre-wrap break-words text-ink">
        {truncate(entry.text, 240)}
      </div>
      <div className="ml-2 flex shrink-0 items-center gap-2">
        {entry.source === "manual" && (
          <Pill variant="info">manual</Pill>
        )}
        <Button
          size="sm"
          variant={isExcluded ? "primary" : "ghost"}
          disabled={busy}
          onClick={onToggle}
        >
          {isExcluded ? "Re-include" : "Remove"}
        </Button>
      </div>
    </div>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function formatTimestamp(d: Draft): string {
  const iso = d.sentAt ?? d.rejectedAt ?? d.approvedAt ?? d.createdAt;
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}
