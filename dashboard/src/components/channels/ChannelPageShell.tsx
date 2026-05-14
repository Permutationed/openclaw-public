"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Textarea,
  Separator,
  ScrollArea,
} from "@/components/ui/primitives";
import { cn, fmtRelative } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";
import type {
  ChannelStaticInfo,
  ChannelTab,
  InboxAdapter,
  InboxItem,
  InboxThread,
  PacerSourceView,
  PacerView,
  QueueView,
  WorkerView,
} from "./types";

export interface ChannelPageShellProps {
  info: ChannelStaticInfo;
  inbox: InboxAdapter;
}

const POLL_MS = 8000;

export function ChannelPageShell({ info, inbox }: ChannelPageShellProps) {
  const channel = info.channel;
  const [inboxList, setInboxList] = React.useState<InboxItem[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [thread, setThread] = React.useState<InboxThread | null>(null);
  const [replyBody, setReplyBody] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);
  // E1-32: when info.tabs is provided, ensure activeTab is the first tab's
  // key (never undefined). When info.tabs is missing/empty, leave undefined
  // — adapters that don't use tabs treat that as "no filter".
  const [activeTab, setActiveTab] = React.useState<string | undefined>(() => {
    const first = info.tabs?.[0]?.key;
    return first ?? undefined;
  });

  const [pacer, setPacer] = React.useState<PacerView | null>(null);
  const [queue, setQueue] = React.useState<QueueView[]>([]);
  const [sent, setSent] = React.useState<QueueView[]>([]);
  const [worker, setWorker] = React.useState<WorkerView | null>(null);

  // BUG_AUDIT #016 — synchronous guard against double-submit on the
  // Start/Pause auto-send button. The ref is set BEFORE the state update
  // so a second click in the same tick (before React re-renders the
  // disabled button) is dropped immediately. The mirrored React state
  // drives the `disabled` attribute on the button so the UI also blocks
  // further clicks once the next render lands.
  const autosendBusyRef = React.useRef(false);
  const [autosendBusy, setAutosendBusy] = React.useState(false);

  // Track a single dismiss timer so a fresh toast cancels the previous one
  // and unmount can clean up. Avoids older toast timers wiping newer
  // messages and "setState on unmounted" warnings.
  const toastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const showToast = React.useCallback((msg: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2500);
  }, []);
  React.useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // The InboxAdapter doesn't expose AbortSignal-aware fetching; the seq
  // guard inside useAbortablePoll prevents stale results from clobbering
  // newer state (BUG_AUDIT A4.1). Selection reconciliation in onSuccess
  // covers the case where the previously-selected lead disappears after a
  // destructive action like "Mute sender" (BUG_AUDIT A4.2) — we also
  // clear `replyBody` on involuntary selection change so a draft for
  // lead A doesn't bleed into lead B's thread.
  // E1-33: stash drafts per selectedId so a poll-driven selection change
  // doesn't silently wipe an in-progress reply. When the selection is
  // forced away (item removed from the inbox), if the user had typed
  // anything we keep the draft and surface a toast — they can paste it
  // into the new selection or revisit the old one when it returns.
  const draftMapRef = React.useRef<Map<string, string>>(new Map());
  const { refresh: loadInbox } = useAbortablePoll<InboxItem[]>({
    fetcher: async () => inbox.list(activeTab),
    intervalMs: POLL_MS,
    // activeTab in deps so a tab change triggers a fresh fetch (and the
    // hook aborts/discards any in-flight result from the previous tab).
    deps: [inbox, activeTab],
    onSuccess: (list) => {
      setInboxList(list);
      setSelectedId((current) => {
        if (current && list.some((item) => item.id === current)) return current;
        if (current !== null) {
          // Stash any in-progress draft against the disappearing id so
          // we can restore it if the item comes back, and warn the user.
          if (replyBody.trim()) {
            draftMapRef.current.set(current, replyBody);
            showToast(
              "Selected item disappeared — your draft was preserved.",
            );
          }
          setReplyBody("");
        }
        const next = list[0]?.id ?? null;
        // Restore any stashed draft for the new selection.
        if (next) {
          const stashed = draftMapRef.current.get(next);
          if (stashed) setReplyBody(stashed);
        }
        return next;
      });
    },
    onError: (err) => showToast(`inbox failed: ${err.message}`),
  });

  // When the user changes tabs, reset the selection AND clear any
  // in-progress reply draft so a stale id and stale text from the previous
  // tab don't survive into the new list.
  React.useEffect(() => {
    setSelectedId(null);
    setThread(null);
    setReplyBody("");
    // loadInbox effect above will refetch via its activeTab dep
  }, [activeTab]);

  React.useEffect(() => {
    if (!selectedId) {
      setThread(null);
      return;
    }
    // clear thread on selectedId change so a slow/failing
    // getThread can't render the OLD thread under the new id. The
    // previous thread state is gated to a loading marker until the
    // fetch resolves; replies submitted in this window were sent
    // against the new id while the user was reading the old thread.
    setThread(null);
    let cancelled = false;
    inbox
      .getThread(selectedId)
      .then((t) => {
        if (!cancelled) setThread(t);
      })
      .catch((err) => {
        if (!cancelled) {
          showToast(`thread fetch failed: ${(err as Error).message}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [inbox, selectedId, showToast]);

  // Per-loader seq guards live inside useAbortablePoll: each call aborts the
  // prior in-flight controller and bumps a per-instance seq counter, so a
  // slow prior tick can't clobber state when a fresher tick lands.
  // Pacer is loaded once on mount + on channel change (no recurring poll, matching prior behavior).
  const { refresh: loadPacer } = useAbortablePoll<PacerView | null>({
    fetcher: async (signal) => {
      const r = await fetch(`/api/channels/${channel}/pacer`, {
        cache: "no-store",
        signal,
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j.pacer as PacerView;
    },
    deps: [channel],
    onSuccess: (p) => {
      if (p) setPacer(p);
    },
  });

  const { refresh: loadQueue } = useAbortablePoll<{ queue: QueueView[]; sent: QueueView[] } | null>({
    fetcher: async (signal) => {
      const r = await fetch(`/api/channels/${channel}/queue`, {
        cache: "no-store",
        signal,
      });
      if (!r.ok) return null;
      const j = await r.json();
      return {
        queue: (j.queue ?? []) as QueueView[],
        sent: (j.sent ?? []) as QueueView[],
      };
    },
    intervalMs: POLL_MS,
    deps: [channel],
    onSuccess: (j) => {
      if (!j) return;
      setQueue(j.queue);
      setSent(j.sent);
    },
  });

  // Poll the read-only /worker/status path (NOT /worker/start) so the
  // recurring poller doesn't go through the auth-gated start endpoint.
  // POST on /worker/start still kicks the worker on user action (toggle).
  const { refresh: _loadWorker } = useAbortablePoll<WorkerView | null>({
    fetcher: async (signal) => {
      const r = await fetch(`/api/channels/${channel}/worker/status`, {
        cache: "no-store",
        signal,
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j.worker as WorkerView;
    },
    intervalMs: POLL_MS,
    deps: [channel],
    onSuccess: (w) => {
      if (w) setWorker(w);
    },
  });

  async function handleReply() {
    if (!selectedId || !replyBody.trim()) return;
    // E1-34: thread for the current selectedId may not yet be loaded
    // (selectedId effect clears it whenever selection changes). Refuse to
    // send blind — otherwise the user is reading a placeholder while the
    // reply gets posted against a completely different thread.
    if (!thread || thread.id !== selectedId) {
      showToast("Loading thread — try again in a moment.");
      return;
    }
    // Capture the id at the moment we send so a poll-driven selection
    // change between here and the network round-trip can't redirect us.
    const targetId = selectedId;
    setBusy(true);
    try {
      const r = await inbox.reply(targetId, replyBody.trim());
      if (!r.ok) throw new Error(r.error ?? "reply failed");
      setReplyBody("");
      // Clear any stashed draft for this id since it's been sent.
      draftMapRef.current.delete(targetId);
      showToast("reply sent");
      await loadInbox();
    } catch (err) {
      showToast(`reply failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // E1-35: rowAction currently only supports a single literal "primary" key.
  // The InboxAdapter signature accepts any string; future support for
  // multiple row actions should extend ChannelStaticInfo with an array of
  // labelled actions and pass the chosen action key here.
  async function handleRowAction() {
    if (!selectedId || !inbox.rowAction) return;
    setBusy(true);
    try {
      const r = await inbox.rowAction(selectedId, "primary");
      if (!r.ok) throw new Error(r.error ?? "action failed");
      showToast("done");
      await loadInbox();
    } catch (err) {
      showToast(`action failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // every keystroke fires a PATCH and commits the response.
  // A slower earlier PATCH could land after a faster later one, reverting
  // the user's edit. Track a monotonic request sequence and discard
  // stale responses.
  const patchSeqRef = React.useRef(0);
  async function patchPacer(patch: Partial<PacerView>) {
    const mySeq = ++patchSeqRef.current;
    try {
      const r = await fetch(`/api/channels/${channel}/pacer`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? "pacer patch failed");
      // discard if a newer request started while we were
      // in flight — otherwise an out-of-order response reverts the
      // user's most recent edit.
      if (mySeq !== patchSeqRef.current) return;
      setPacer(j.pacer as PacerView);
    } catch (err) {
      // Same staleness guard for the error path: a stale failed PATCH
      // shouldn't toast over a successful newer PATCH.
      if (mySeq !== patchSeqRef.current) return;
      showToast((err as Error).message);
    }
  }

  async function toggleAutosend() {
    if (!pacer) return;
    // Synchronous in-flight guard (BUG_AUDIT #016). The ref check + set
    // happens before any await, so a second click delivered in the same
    // tick (before React commits the disabled state) is dropped here.
    if (autosendBusyRef.current) return;
    autosendBusyRef.current = true;
    setAutosendBusy(true);
    try {
      if (pacer.enabled) {
        const r = await fetch(`/api/channels/${channel}/worker/stop`, { method: "POST" });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? "auto-send stop failed");
        setPacer(j.pacer as PacerView);
        setWorker(j.worker as WorkerView);
      } else {
        const r = await fetch(`/api/channels/${channel}/worker/start`, { method: "POST" });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? "auto-send start failed");
        setWorker(j.worker as WorkerView);
        void loadPacer();
      }
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      autosendBusyRef.current = false;
      setAutosendBusy(false);
    }
  }

  async function refreshSource() {
    setBusy(true);
    try {
      const r = await fetch(`/api/channels/${channel}/source/refresh`, { method: "POST" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? "refresh failed");
      showToast(`refreshed: +${j.enqueued ?? 0} candidates`);
      await loadQueue();
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleCsvImport(file: File) {
    // E1-37: reject huge CSVs before reading into memory; both file.text()
    // and JSON.stringify would otherwise OOM the tab.
    const MAX_CSV_BYTES = 25 * 1024 * 1024; // 25 MB
    if (file.size > MAX_CSV_BYTES) {
      showToast(
        `CSV too large (${Math.round(file.size / (1024 * 1024))}MB) — limit is ${MAX_CSV_BYTES / (1024 * 1024)}MB.`,
      );
      return;
    }
    setBusy(true);
    try {
      const text = await file.text();
      const r = await fetch(`/api/channels/${channel}/source/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv: text, path: file.name }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? "import failed");
      if (j?.mode === "email-campaign" && typeof j.totalRows === "number") {
        showToast(`Imported ${j.totalRows} rows`);
      } else {
        showToast(`imported ${j.enqueued} (${j.skipped} skipped)`);
      }
      await loadQueue();
      await loadPacer();
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bg-surface min-h-full">
      <ShellHeader
        info={info}
        pacer={pacer}
        worker={worker}
        onToggleAutosend={toggleAutosend}
        autosendBusy={autosendBusy}
      />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-0 min-h-[720px]">
        <InboxColumn
          info={info}
          inbox={inboxList}
          selectedId={selectedId}
          onSelect={(id) => {
            // Clear any in-progress reply draft when switching rows so the
            // body doesn't leak across threads (e.g. start typing on row A,
            // click row B, the draft no longer follows).
            setSelectedId((current) => {
              if (current !== id) setReplyBody("");
              return id;
            });
          }}
          thread={thread}
          replyBody={replyBody}
          onReplyChange={setReplyBody}
          onReply={handleReply}
          onRowAction={handleRowAction}
          busy={busy}
          tabs={info.tabs}
          activeTab={activeTab}
          onTabChange={setActiveTab}
        />
        <OutboundColumn
          channel={channel}
          info={info}
          pacer={pacer}
          worker={worker}
          queue={queue}
          sent={sent}
          onPatchPacer={patchPacer}
          onRefresh={refreshSource}
          onImportCsv={handleCsvImport}
          busy={busy}
        />
      </div>
      {info.belowShell && <div className="border-t-2 border-ink p-4">{info.belowShell}</div>}
      {toast && (
        <div className="fixed bottom-6 right-6 px-4 py-2 border-2 border-ink bg-surface shadow-brut text-sm font-mono">
          {toast}
        </div>
      )}
    </div>
  );
}

function ShellHeader({
  info,
  pacer,
  worker,
  onToggleAutosend,
  autosendBusy,
}: {
  info: ChannelStaticInfo;
  pacer: PacerView | null;
  worker: WorkerView | null;
  onToggleAutosend: () => void;
  autosendBusy: boolean;
}) {
  const enabled = !!pacer?.enabled;
  const autoSendDisabled = info.canAutoSend === false;
  return (
    <div className="flex items-center justify-between border-b-2 border-ink bg-surface-2 px-7 py-3.5 gap-4 flex-wrap">
      <div className="text-sm text-ink-soft">
        workspace / <span className="text-ink font-bold">{info.label}</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <Pill variant={info.connected ? "ok" : "err"}>{info.connectionLabel}</Pill>
        {autoSendDisabled ? (
          <Pill variant="warn">auto-send disabled</Pill>
        ) : (
          <>
            {pacer && (
              <Pill variant={enabled ? "accent" : "default"}>
                {enabled ? "auto-send ON" : "auto-send OFF"}
                {worker?.running && pacer.enabled
                  ? ` · ${pacer.burstTotal}/${pacer.burstWindowMinutes}min`
                  : ""}
              </Pill>
            )}
            {worker?.running && typeof worker.nextSendInMs === "number" && (
              <Pill variant="default">
                next in {Math.round(worker.nextSendInMs / 1000)}s
              </Pill>
            )}
            <Button
              variant={enabled ? "danger" : "primary"}
              size="sm"
              onClick={onToggleAutosend}
              disabled={autosendBusy}
            >
              {enabled ? "Pause auto-send" : "Start auto-send"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function InboxColumn({
  info,
  inbox,
  selectedId,
  onSelect,
  thread,
  replyBody,
  onReplyChange,
  onReply,
  onRowAction,
  busy,
  tabs,
  activeTab,
  onTabChange,
}: {
  info: ChannelStaticInfo;
  inbox: InboxItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  thread: InboxThread | null;
  replyBody: string;
  onReplyChange: (v: string) => void;
  onReply: () => void;
  onRowAction: () => void;
  busy: boolean;
  tabs?: ChannelTab[];
  activeTab?: string;
  onTabChange?: (key: string) => void;
}) {
  // ARIA tablist focus management: keep refs to each tab button so the
  // arrow-key handler can both change selection AND move DOM focus to the
  // newly-selected tab (otherwise focus is stranded on a tabIndex=-1
  // button and Tab leaves the tablist immediately).
  const tabRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

  return (
    <div className="border-r-2 border-ink flex flex-col min-h-[720px]">
      <div className="border-b-2 border-ink">
        <div className="px-4 py-3 flex items-center justify-between">
          <CardTitle>{info.inboxHeading}</CardTitle>
          <Pill variant="default">{inbox.length}</Pill>
        </div>
        {tabs && tabs.length > 0 && (
          <div
            role="tablist"
            aria-label={`${info.label} inbox`}
            className="flex border-t-2 border-ink"
          >
            {tabs.map((t) => {
              const isSelected = activeTab === t.key;
              return (
                <button
                  key={t.key}
                  ref={(el) => {
                    tabRefs.current[t.key] = el;
                  }}
                  role="tab"
                  aria-selected={isSelected}
                  // Roving tabindex: only the active tab is reachable via
                  // Tab; arrow keys move focus across the rest.
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => onTabChange?.(t.key)}
                  onKeyDown={(e) => {
                    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                    e.preventDefault();
                    const idx = tabs.findIndex((x) => x.key === activeTab);
                    if (idx < 0) return;
                    const delta = e.key === "ArrowRight" ? 1 : -1;
                    const next = tabs[(idx + delta + tabs.length) % tabs.length];
                    if (!next) return;
                    onTabChange?.(next.key);
                    // Move keyboard focus to the new tab so subsequent
                    // ArrowRight/Left presses keep working and Tab cycles
                    // out to the next interactive element instead of
                    // bouncing off a tabIndex=-1 button.
                    tabRefs.current[next.key]?.focus();
                  }}
                  className={cn(
                    "px-3 py-2 font-mono text-[11px] font-bold uppercase tracking-wider border-r-2 border-ink",
                    isSelected ? "bg-ink text-white" : "bg-surface text-ink-mute hover:text-ink",
                  )}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-[260px_1fr] flex-1 min-h-0">
        <ScrollArea className="border-r-2 border-ink">
          {inbox.length === 0 && (
            <div className="text-center text-xs font-mono text-ink-mute py-12">
              inbox empty
            </div>
          )}
          {inbox.map((row) => (
            <button
              key={row.id}
              onClick={() => onSelect(row.id)}
              className={cn(
                "w-full text-left px-4 py-3 border-b border-border-soft hover:bg-surface-2",
                selectedId === row.id && "bg-surface-2",
              )}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-xs font-bold text-ink truncate">
                  {row.fromLabel}
                </span>
                <span className="text-[10px] font-mono text-ink-mute">
                  {fmtRelative(row.receivedAt)}
                </span>
              </div>
              {row.subject && (
                <div className="text-xs text-ink-soft truncate">{row.subject}</div>
              )}
              <div className="text-[11px] text-ink-mute line-clamp-2 mt-0.5">
                {row.preview}
              </div>
              {row.meta && (
                <div className="flex flex-wrap items-center gap-2 mt-1.5 text-[10px] font-mono text-ink-mute">
                  {row.meta.categoryPill && (
                    <Pill variant={row.meta.categoryPill.tone ?? "default"}>{row.meta.categoryPill.label}</Pill>
                  )}
                  {typeof row.meta.confidencePct === "number" && <span>{row.meta.confidencePct}%</span>}
                  {row.meta.targetInbox && <span>→ {row.meta.targetInbox}</span>}
                </div>
              )}
              {row.unread && (
                <Pill variant="accent" className="mt-1">
                  unread
                </Pill>
              )}
            </button>
          ))}
        </ScrollArea>
        <div className="flex flex-col min-h-0">
          <ScrollArea className="flex-1 px-4 py-4">
            {thread ? (
              <ThreadView thread={thread} />
            ) : (
              <div className="text-xs font-mono text-ink-mute text-center py-12">
                {selectedId ? "loading thread…" : "select a message"}
              </div>
            )}
          </ScrollArea>
          {selectedId && info.canReply !== false && (
            <div className="border-t-2 border-ink p-4 space-y-2">
              {info.replyHint && (
                <div className="text-[11px] font-mono text-ink-mute">
                  {info.replyHint}
                </div>
              )}
              <Textarea
                value={replyBody}
                onChange={(e) => onReplyChange(e.target.value)}
                placeholder="Write a reply…"
                className="min-h-[100px]"
              />
              <div className="flex justify-between gap-2">
                {info.rowActionLabel && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={onRowAction}>
                    {info.rowActionLabel}
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || !replyBody.trim()}
                  onClick={onReply}
                  className={info.rowActionLabel ? undefined : "ml-auto"}
                >
                  Send reply
                </Button>
              </div>
            </div>
          )}
          {selectedId && info.canReply === false && (
            <div className="border-t-2 border-ink px-4 py-3 text-[11px] font-mono text-ink-mute">
              {info.replyHint ?? "Replies happen in the destination app for this channel."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ThreadView({ thread }: { thread: InboxThread }) {
  return (
    <div className="space-y-3">
      <div>
        <div className="text-sm font-bold text-ink">{thread.subject ?? "(no subject)"}</div>
        <div className="text-xs text-ink-mute">{thread.participants}</div>
      </div>
      <Separator />
      {thread.messages.map((m) => (
        <div
          key={m.id}
          className={cn(
            "border-2 border-ink p-3 text-sm",
            m.outbound ? "bg-surface-2" : "bg-surface",
          )}
        >
          <div className="flex justify-between text-[11px] font-mono uppercase text-ink-mute mb-1">
            <span>{m.fromLabel}</span>
            <span>{fmtRelative(m.sentAt)}</span>
          </div>
          <div className="whitespace-pre-wrap text-ink leading-relaxed">{m.body}</div>
        </div>
      ))}
    </div>
  );
}

function OutboundColumn({
  channel,
  info,
  pacer,
  worker,
  queue,
  sent,
  onPatchPacer,
  onRefresh,
  onImportCsv,
  busy,
}: {
  channel: string;
  info: ChannelStaticInfo;
  pacer: PacerView | null;
  worker: WorkerView | null;
  queue: QueueView[];
  sent: QueueView[];
  onPatchPacer: (p: Partial<PacerView>) => void;
  onRefresh: () => void;
  onImportCsv: (file: File) => void;
  busy: boolean;
}) {
  const fileRef = React.useRef<HTMLInputElement>(null);
  const autoSendDisabled = info.canAutoSend === false;
  const hideLegacyQueue = info.hideLegacyQueue === true;

  return (
    <div className="flex flex-col min-h-[720px]">
      <div className="border-b-2 border-ink px-4 py-3 flex items-center justify-between gap-2">
        <CardTitle>{info.outboundHeading}</CardTitle>
        <div className="flex items-center gap-2">
          <Pill variant="default">{queue.length} queued</Pill>
          {!autoSendDisabled && (
            <Pill variant={worker?.running ? "ok" : "default"}>
              {worker?.running ? "worker running" : "worker idle"}
            </Pill>
          )}
        </div>
      </div>
      {autoSendDisabled ? (
        <div className="p-4 space-y-4">
          <div className="text-xs font-mono text-ink-mute leading-relaxed">
            {info.autoSendDisabledReason ?? "Auto-send is disabled for this channel."}
          </div>
          {info.outboundPanel}
        </div>
      ) : (
        <div className="p-4 space-y-4">
          <PacerControls pacer={pacer} onPatch={onPatchPacer} />
          <SourceControls
            channel={channel}
            pacer={pacer}
            onPatch={onPatchPacer}
            onRefresh={onRefresh}
            onImport={() => fileRef.current?.click()}
            busy={busy}
          />
          {info.outboundPanel}
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImportCsv(f);
              e.target.value = "";
            }}
          />
        </div>
      )}
      {!hideLegacyQueue && (
        <>
          <Separator />
          <div className="px-4 pt-4 text-xs font-mono uppercase tracking-wider text-ink-soft">
            Queue · {queue.length}
          </div>
          <ScrollArea className="flex-1 px-4 pb-4 max-h-[280px]">
            {queue.length === 0 && (
              <div className="text-xs font-mono text-ink-mute py-6 text-center">
                queue empty
              </div>
            )}
            {queue.map((item, idx) => (
              <div
                key={item.id}
                className={cn(
                  "border-2 border-ink bg-surface px-3 py-2 my-2 text-xs",
                  idx === 0 && "shadow-brut-acc",
                )}
              >
                <div className="flex justify-between mb-1">
                  <span className="font-mono font-bold truncate">{item.recipient}</span>
                  {idx === 0 && <Pill variant="accent">next</Pill>}
                </div>
                {item.subject && (
                  <div className="text-ink-soft truncate">{item.subject}</div>
                )}
                <div className="text-ink-mute line-clamp-2">{item.body}</div>
              </div>
            ))}
          </ScrollArea>
          <div className="px-4 pt-2 text-xs font-mono uppercase tracking-wider text-ink-soft">
            Recent sends · last {Math.min(sent.length, 10)}
          </div>
          <ScrollArea className="px-4 pb-4 max-h-[180px]">
            {sent.length === 0 && (
              <div className="text-xs font-mono text-ink-mute py-4 text-center">
                no sends yet
              </div>
            )}
            {sent
              .slice(-10)
              .reverse()
              .map((item) => (
                <div
                  key={item.id}
                  className="flex justify-between border-b border-border-soft py-1.5 text-xs"
                >
                  <span className="font-mono truncate flex-1">
                    {item.status === "sent" ? "✓" : "✗"} {item.recipient}
                  </span>
                  <span className="text-ink-mute font-mono ml-2">
                    {item.sentAt ? fmtRelative(item.sentAt) : ""}
                  </span>
                </div>
              ))}
          </ScrollArea>
        </>
      )}
    </div>
  );
}

// E1-36: debounce + clamp PacerControls patches so individual keystrokes
// don't fire one PATCH per character (which lets the server briefly
// persist mid-typed values like 2 while the user is typing 22).
// E1-40: enforce client-side bounds (burstTotal: 1..1000, burstWindowMinutes: 1..1440)
// rather than relying on the server to clamp.
const PACER_BURST_TOTAL_MAX = 1000;
const PACER_BURST_WINDOW_MAX = 1440; // 24h
const PACER_PATCH_DEBOUNCE_MS = 400;

function PacerControls({
  pacer,
  onPatch,
}: {
  pacer: PacerView | null;
  onPatch: (p: Partial<PacerView>) => void;
}) {
  // Local mirror of the controlled values so typing feels responsive while
  // the network patch is debounced. Re-syncs from the authoritative `pacer`
  // prop whenever the server returns new state — but only for fields that
  // the user isn't actively editing (M9). Without the dirtyFieldsRef guard,
  // a slow PATCH response that lands after the user has typed a newer value
  // would echo back the older server state and overwrite their in-progress
  // edit.
  const [burstTotal, setBurstTotal] = React.useState<string>(() =>
    pacer ? String(pacer.burstTotal) : "",
  );
  const [burstWindowMinutes, setBurstWindowMinutes] = React.useState<string>(
    () => (pacer ? String(pacer.burstWindowMinutes) : ""),
  );
  const [quietHoursLocal, setQuietHoursLocal] = React.useState<string>(() =>
    pacer?.quietHoursLocal ?? "",
  );

  // Tracks which fields the user has touched but whose PATCH hasn't yet
  // flushed (or whose server echo we want to ignore). A field is added on
  // onChange and cleared once the debounce-driven PATCH actually fires —
  // the local state is then authoritative again from the next pacer prop.
  const dirtyFieldsRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    if (!pacer) return;
    // Re-sync from the authoritative pacer prop, but only for fields the
    // user isn't currently editing. A field is considered dirty until the
    // server's echoed value matches the local value — at that point the
    // dirty flag clears and future server pushes are honored.
    if (dirtyFieldsRef.current.has("burstTotal")) {
      if (String(pacer.burstTotal) === burstTotal) {
        dirtyFieldsRef.current.delete("burstTotal");
      }
    } else {
      setBurstTotal(String(pacer.burstTotal));
    }
    if (dirtyFieldsRef.current.has("burstWindowMinutes")) {
      if (String(pacer.burstWindowMinutes) === burstWindowMinutes) {
        dirtyFieldsRef.current.delete("burstWindowMinutes");
      }
    } else {
      setBurstWindowMinutes(String(pacer.burstWindowMinutes));
    }
    if (dirtyFieldsRef.current.has("quietHoursLocal")) {
      if ((pacer.quietHoursLocal ?? "") === quietHoursLocal) {
        dirtyFieldsRef.current.delete("quietHoursLocal");
      }
    } else {
      setQuietHoursLocal(pacer.quietHoursLocal ?? "");
    }
    // burstTotal/burstWindowMinutes/quietHoursLocal are read inside but we
    // intentionally only re-run on `pacer` change — comparing to the
    // current local mirror only matters at the moment the prop arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pacer]);

  const debounceRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  React.useEffect(() => {
    const map = debounceRef.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    };
  }, []);
  const schedulePatch = React.useCallback(
    (key: string, payload: Partial<PacerView>) => {
      // Mark the field dirty as soon as the user types. The dirty flag
      // stays set until a server echo arrives whose value matches the
      // most-recently-typed local value — at which point the parent's
      // pacer prop is in sync with the user's intent and we can safely
      // re-accept syncs into the local mirror. This is more robust than
      // clearing on PATCH-fire, because debounced or out-of-order
      // responses can still echo a stale value AFTER the dirty flag was
      // dropped.
      dirtyFieldsRef.current.add(key);
      const map = debounceRef.current;
      const prev = map.get(key);
      if (prev) clearTimeout(prev);
      map.set(
        key,
        setTimeout(() => {
          onPatch(payload);
          map.delete(key);
        }, PACER_PATCH_DEBOUNCE_MS),
      );
    },
    [onPatch],
  );

  if (!pacer) {
    return <div className="text-xs font-mono text-ink-mute">loading pacer…</div>;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Auto-send rate</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
              Send N
            </span>
            <Input
              type="number"
              min={1}
              max={PACER_BURST_TOTAL_MAX}
              value={burstTotal}
              onChange={(e) => {
                // M9 followup: mark dirty on EVERY user change, not just
                // changes that pass schedulePatch's `n > 0` gate. A user
                // who clears the input (empty string, "0", non-numeric)
                // previously slipped through and a subsequent server-echo
                // restored the old value. The dirty flag must reflect
                // user intent, not server-validity.
                dirtyFieldsRef.current.add("burstTotal");
                setBurstTotal(e.target.value);
                const n = Number(e.target.value);
                if (Number.isFinite(n) && n > 0) {
                  schedulePatch("burstTotal", {
                    burstTotal: Math.min(
                      PACER_BURST_TOTAL_MAX,
                      Math.max(1, Math.floor(n)),
                    ),
                  });
                }
              }}
              onBlur={() => {
                const n = Number(burstTotal);
                const isValid = Number.isFinite(n) && n > 0;
                const clamped = isValid
                  ? Math.min(PACER_BURST_TOTAL_MAX, Math.max(1, Math.floor(n)))
                  : pacer.burstTotal;
                setBurstTotal(String(clamped));
                // BUG_AUDIT #017 — when the local value falls back to the
                // authoritative server value (because the user typed
                // something invalid like "" or "abc"), the dirty flag must
                // be cleared so the next server echo can re-sync the field.
                // Otherwise a single accidental clear leaves the field
                // permanently quarantined from server updates.
                if (!isValid) {
                  dirtyFieldsRef.current.delete("burstTotal");
                }
              }}
            />
          </label>
          <label className="block">
            <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
              Per M minutes
            </span>
            <Input
              type="number"
              min={1}
              max={PACER_BURST_WINDOW_MAX}
              value={burstWindowMinutes}
              onChange={(e) => {
                // M9 followup: same as burstTotal — mark dirty on every
                // user change so a clear/invalid value can't be overwritten
                // by a stale server echo.
                dirtyFieldsRef.current.add("burstWindowMinutes");
                setBurstWindowMinutes(e.target.value);
                const n = Number(e.target.value);
                if (Number.isFinite(n) && n > 0) {
                  schedulePatch("burstWindowMinutes", {
                    burstWindowMinutes: Math.min(
                      PACER_BURST_WINDOW_MAX,
                      Math.max(1, Math.floor(n)),
                    ),
                  });
                }
              }}
              onBlur={() => {
                const n = Number(burstWindowMinutes);
                const isValid = Number.isFinite(n) && n > 0;
                const clamped = isValid
                  ? Math.min(PACER_BURST_WINDOW_MAX, Math.max(1, Math.floor(n)))
                  : pacer.burstWindowMinutes;
                setBurstWindowMinutes(String(clamped));
                // BUG_AUDIT #017 — clear dirty flag on invalid blur so the
                // server echo can resume populating the field.
                if (!isValid) {
                  dirtyFieldsRef.current.delete("burstWindowMinutes");
                }
              }}
            />
          </label>
        </div>
        <label className="block">
          <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
            Quiet hours (HH-HH local)
          </span>
          <Input
            value={quietHoursLocal}
            placeholder="22-7"
            onChange={(e) => {
              setQuietHoursLocal(e.target.value);
              schedulePatch("quietHoursLocal", { quietHoursLocal: e.target.value });
            }}
          />
        </label>
      </CardContent>
    </Card>
  );
}

function SourceControls({
  channel,
  pacer,
  onPatch,
  onRefresh,
  onImport,
  busy,
}: {
  channel: string;
  pacer: PacerView | null;
  onPatch: (p: Partial<PacerView>) => void;
  onRefresh: () => void;
  onImport: () => void;
  busy: boolean;
}) {
  if (!pacer) return null;
  const source = pacer.source;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Outbound source</CardTitle>
        <select
          value={source.kind}
          onChange={(e) => {
            const kind = e.target.value as PacerSourceView["kind"];
            if (kind === "csv") onPatch({ source: { kind: "csv" } });
            if (kind === "leads")
              onPatch({ source: { kind: "leads", minConfidence: 0.7 } });
            if (kind === "ai-prompt")
              onPatch({
                source: { kind: "ai-prompt", prompt: "", refresh: "manual" },
              });
            if (kind === "email-campaign")
              onPatch({
                source: { kind: "email-campaign", slug: "default", template: "" },
              });
          }}
          className="border-2 border-ink bg-surface px-2 py-1 text-xs font-mono"
        >
          <option value="csv">CSV import</option>
          <option value="leads">Leads feed</option>
          <option value="ai-prompt">AI prompt</option>
          {channel === "email" && (
            <option value="email-campaign">Research campaign</option>
          )}
        </select>
      </CardHeader>
      <CardContent className="space-y-3">
        {source.kind === "csv" && (
          <div className="space-y-2">
            <p className="text-xs text-ink-soft">
              Upload a CSV with columns:{" "}
              <span className="font-mono">name, profile_url, email, first_message</span>
            </p>
            {source.lastImportPath && (
              <div className="text-[11px] font-mono text-ink-mute">
                last import: {source.lastImportPath}
              </div>
            )}
            <Button variant="primary" size="sm" onClick={onImport} disabled={busy}>
              Import CSV
            </Button>
          </div>
        )}
        {source.kind === "leads" && (
          <div className="space-y-2">
            <label className="block">
              <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
                Min confidence
              </span>
              <Input
                type="number"
                step={0.05}
                min={0}
                max={1}
                value={source.minConfidence}
                onChange={(e) =>
                  onPatch({
                    source: {
                      kind: "leads",
                      minConfidence: Math.min(1, Math.max(0, Number(e.target.value) || 0)),
                    },
                  })
                }
              />
            </label>
            <Button variant="primary" size="sm" onClick={onRefresh} disabled={busy}>
              Pull pending leads
            </Button>
          </div>
        )}
        {source.kind === "ai-prompt" && (
          <div className="space-y-2">
            <label className="block">
              <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
                Prompt
              </span>
              <Textarea
                value={source.prompt}
                onChange={(e) =>
                  onPatch({
                    source: {
                      kind: "ai-prompt",
                      prompt: e.target.value,
                      refresh: source.refresh,
                    },
                  })
                }
                placeholder="DM founders working on biotech tooling who recently raised…"
                className="min-h-[100px]"
              />
            </label>
            <div className="flex items-center gap-2">
              <select
                value={source.refresh}
                onChange={(e) =>
                  onPatch({
                    source: {
                      kind: "ai-prompt",
                      prompt: source.prompt,
                      refresh: e.target.value as "manual" | "daily",
                    },
                  })
                }
                className="border-2 border-ink bg-surface px-2 py-1 text-xs font-mono"
              >
                <option value="manual">Manual refresh</option>
                <option value="daily">Refresh daily</option>
              </select>
              <Button variant="primary" size="sm" onClick={onRefresh} disabled={busy}>
                Generate now
              </Button>
            </div>
            {source.lastRefreshAt && (
              <div className="text-[11px] font-mono text-ink-mute">
                last refresh: {fmtRelative(source.lastRefreshAt)}
              </div>
            )}
          </div>
        )}
        {source.kind === "email-campaign" && (
          <CampaignSourcePanel
            channel={channel}
            source={source}
            onPatch={onPatch}
            onImportClick={onImport}
            busy={busy}
          />
        )}
      </CardContent>
    </Card>
  );
}

function CampaignSourcePanel({
  channel,
  source,
  onPatch,
  onImportClick,
  busy,
}: {
  channel: string;
  source: Extract<PacerSourceView, { kind: "email-campaign" }>;
  onPatch: (p: Partial<PacerView>) => void;
  onImportClick: () => void;
  busy: boolean;
}) {
  const [running, setRunning] = React.useState(false);
  const [status, setStatus] = React.useState<{
    counts: { total: number; researched: number; pending: number; errored: number };
    lastStoppedReason: string | null;
    lastResearchAt: string | null;
  } | null>(null);

  // E1-38: AbortController + alive ref so an in-flight loadStatus that
  // resolves after the panel unmounts (or after channel switches away from
  // "email") doesn't setState on a dead component.
  const aliveRef = React.useRef(true);
  const statusAbortRef = React.useRef<AbortController | null>(null);
  const [startErr, setStartErr] = React.useState<string | null>(null);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      statusAbortRef.current?.abort();
    };
  }, []);

  const loadStatus = React.useCallback(async () => {
    if (channel !== "email") return;
    statusAbortRef.current?.abort();
    const ctrl = new AbortController();
    statusAbortRef.current = ctrl;
    try {
      const r = await fetch("/api/channels/email/source/research/status", {
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (r.ok) setStatus(await r.json());
    } catch {
      /* swallow (including AbortError) */
    } finally {
      if (statusAbortRef.current === ctrl) statusAbortRef.current = null;
    }
  }, [channel]);

  React.useEffect(() => {
    void loadStatus();
    const id = setInterval(loadStatus, 8000);
    return () => clearInterval(id);
  }, [loadStatus]);

  async function startResearch() {
    setRunning(true);
    setStartErr(null);
    try {
      // E1-39: check response status; surface server error so a failing
      // research kick isn't silent.
      const r = await fetch("/api/channels/email/source/research", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!r.ok) {
        let msg = `research http ${r.status}`;
        try {
          const j = await r.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* ignore */
        }
        if (aliveRef.current) setStartErr(msg);
      }
      await loadStatus();
    } catch (e) {
      if (aliveRef.current) {
        setStartErr(String((e as Error)?.message ?? e));
      }
    } finally {
      if (aliveRef.current) setRunning(false);
    }
  }

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
          Slug
        </span>
        <Input
          value={source.slug}
          onChange={(e) =>
            onPatch({
              source: {
                kind: "email-campaign",
                slug: e.target.value,
                template: source.template,
                lastResearchAt: source.lastResearchAt,
              },
            })
          }
          placeholder="default"
        />
      </label>
      <label className="block">
        <span className="text-[10px] uppercase tracking-wider text-ink-soft font-mono">
          Template (use any &lt;placeholders&gt; you want — the model fills them)
        </span>
        <Textarea
          value={source.template}
          onChange={(e) =>
            onPatch({
              source: {
                kind: "email-campaign",
                slug: source.slug,
                template: e.target.value,
                lastResearchAt: source.lastResearchAt,
              },
            })
          }
          placeholder={"Hi <first name>,\n\nReaching out because <insert vertical>…"}
          className="min-h-[140px]"
        />
      </label>
      <div className="flex items-center gap-2 flex-wrap">
        <Button variant="default" size="sm" onClick={onImportClick} disabled={busy}>
          Upload targets CSV
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={startResearch}
          disabled={busy || running || !source.template.trim()}
        >
          {running ? "Researching…" : "Research + enqueue"}
        </Button>
      </div>
      {startErr && (
        <div className="text-[11px] font-mono text-red-400">{startErr}</div>
      )}
      {status && (
        <div className="text-[11px] font-mono text-ink-mute">
          {status.counts.researched}/{status.counts.total} researched ·{" "}
          {status.counts.pending} pending · {status.counts.errored} errors
          {status.lastStoppedReason ? ` · last stop: ${status.lastStoppedReason}` : ""}
        </div>
      )}
    </div>
  );
}
