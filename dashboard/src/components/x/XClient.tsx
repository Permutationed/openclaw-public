"use client";

import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { Button, Textarea, Input } from "@/components/ui/primitives";
import { ThreadBuilder } from "@/components/x/ThreadBuilder";
import { TweetStats } from "@/components/x/TweetStats";
import { ScheduleQueue } from "@/components/x/ScheduleQueue";
import { EngageQueue } from "@/components/x/EngageQueue";
import type { TweetData } from "@/components/x/Tweet";
import type { XChannelState } from "@/lib/dashboard/live-data";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

type JsonItem = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function tweetsFrom(items: JsonItem[], fallbackVendor: string): TweetData[] {
  return items.slice(0, 8).map((item, index) => {
    const body = text(item.body) || text(item.text) || "(queued item has no body)";
    return {
      n: index + 1,
      body,
      count: body.length,
      meta: `${text(item.vendor) || fallbackVendor} · ${text(item.status) || "queued"}`,
    };
  });
}

function shortBody(value: unknown): string {
  const body = text(value);
  return body.length > 48 ? `${body.slice(0, 45)}...` : body || "(no body)";
}

function relative(value: unknown): string {
  const raw = text(value);
  if (!raw) return "queued";
  const ms = Date.now() - Date.parse(raw);
  if (!Number.isFinite(ms)) return "queued";
  if (ms < 60_000) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function XClient({ initialState }: { initialState: XChannelState }) {
  const [state, setState] = React.useState(initialState);
  const [tab, setTab] = React.useState<"queue" | "sent">("queue");
  const [composerOpen, setComposerOpen] = React.useState(false);
  const [draftText, setDraftText] = React.useState("");
  const [replyUrl, setReplyUrl] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  // Versioned refresh: discard responses from an older call so a slow
  // background refresh started before a mutation (e.g. saveDraft) can't
  // land its stale result on top of the optimistic update. The hook fires
  // once on mount; subsequent refreshes go through `refresh()` from buttons
  // and post-mutation flows.
  type StatusJson = {
    mode?: XChannelState["mode"];
    paused?: boolean;
    postizConfigured?: boolean;
    browserConfigured?: boolean;
    queue?: JsonItem[];
    sent?: JsonItem[];
    queueErrors?: JsonItem[];
  };
  const { refresh: doRefresh } = useAbortablePoll<StatusJson | null>({
    fetcher: async (signal) => {
      const r = await fetch("/api/channels/x/status", {
        cache: "no-store",
        signal,
      });
      if (!r.ok) return null;
      return (await r.json()) as StatusJson;
    },
    onSuccess: (j) => {
      if (!j) return;
      setState((s) => ({
        ...s,
        mode: j.mode ?? s.mode,
        paused: j.paused ?? s.paused,
        postizConfigured: j.postizConfigured ?? s.postizConfigured,
        browserConfigured: j.browserConfigured ?? s.browserConfigured,
        queue: j.queue ?? s.queue,
        sent: j.sent ?? s.sent,
        errors: j.queueErrors ?? s.errors,
      }));
    },
  });
  const refresh = doRefresh;

  async function saveDraft() {
    if (!draftText.trim() || busy) return;
    setBusy(true);
    setNotice("Saving X draft locally...");
    try {
      const r = await fetch("/api/channels/x/draft", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: draftText,
          kind: replyUrl.trim() ? "reply" : "post",
          replyToUrl: replyUrl.trim() || undefined,
        }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        item?: JsonItem;
        error?: string;
      };
      if (!r.ok) throw new Error(j.error ?? `status ${r.status}`);
      if (j.item) {
        setState((s) => ({ ...s, queue: [j.item as JsonItem, ...s.queue] }));
      }
      setDraftText("");
      setReplyUrl("");
      setComposerOpen(false);
      setTab("queue");
      setNotice("X draft saved to the local queue. Nothing was posted.");
    } catch (err) {
      setNotice(`X draft failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const visibleItems = tab === "queue" ? state.queue : state.sent;
  const tweets = tweetsFrom(visibleItems, state.mode.activeSender);
  const replies = state.queue.filter((item) => item.kind === "reply" || item.replyToUrl);
  const statsRows = [
    { label: "active sender", value: state.mode.activeSender, accent: true },
    { label: "post mode", value: state.mode.posts },
    { label: "reply mode", value: state.mode.replies },
    { label: "queue depth", value: state.queue.length },
    { label: "sent count", value: state.sent.length },
    { label: "failed attempts", value: state.errors.length },
    { label: "paused", value: state.paused ? "yes" : "no" },
  ];
  const scheduledEntries = state.queue.map((item) => ({
    when: relative(item.createdAt),
    what: shortBody(item.body ?? item.text),
    accent: item.status === "queued",
  }));
  const engageEntries = replies.map((item) => ({
    handle: text(item.recipient) || text(item.replyToUrl) || "reply",
    action: text(item.status) || "queued",
  }));

  return (
    <div className="bg-surface min-h-full">
      <div className="flex flex-col gap-3 border-b-2 border-ink bg-surface-2 px-7 py-3.5 xl:flex-row xl:items-center xl:justify-between">
        <div className="text-sm text-ink-soft">
          workspace / <span className="text-ink font-bold">X</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Pill variant={state.browserConfigured || state.postizConfigured ? "ok" : "warn"}>
            sender {state.mode.activeSender} · browser {state.browserConfigured ? "ready" : "missing"} · postiz {state.postizConfigured ? "ready" : "missing"}
          </Pill>
          <Button variant={tab === "queue" ? "primary" : "ghost"} size="sm" onClick={() => setTab("queue")}>
            Queue ({state.queue.length})
          </Button>
          <Button variant={tab === "sent" ? "primary" : "ghost"} size="sm" onClick={() => setTab("sent")}>
            Sent ({state.sent.length})
          </Button>
          <Button variant="primary" size="sm" onClick={() => setComposerOpen((v) => !v)}>
            + New thread
          </Button>
        </div>
      </div>
      {composerOpen ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-4">
          <Input
            value={replyUrl}
            onChange={(e) => setReplyUrl(e.target.value)}
            placeholder="Optional reply URL"
            aria-label="Optional reply URL"
          />
          <Textarea
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            rows={3}
            maxLength={280}
            placeholder="Write an X draft. This saves locally; it does not post."
            aria-label="X draft text"
            className="mt-3"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-ink-soft">{draftText.length}/280</span>
            <Button size="sm" variant="ghost" onClick={() => setComposerOpen(false)}>
              Close
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !draftText.trim()}
              onClick={saveDraft}
            >
              {busy ? "Saving..." : "Save local draft"}
            </Button>
          </div>
        </div>
      ) : null}
      {notice ? (
        <div className="border-b-2 border-ink bg-surface px-7 py-2 font-mono text-xs text-ink-soft">
          {notice}
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-4 px-7 pb-7 pt-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <ThreadBuilder
          title={tab === "queue" ? "Local X queue" : "Sent X posts"}
          status={state.paused ? "paused" : state.mode.posts}
          statusVariant={state.paused ? "err" : state.queue.length > 0 ? "warn" : "ok"}
          tweets={tweets}
          onRegenerateHook={() => setNotice("Hook regeneration needs a selected draft and model call; no post was made.")}
          onAddReply={() => {
            setComposerOpen(true);
            setNotice("Paste a reply URL to save a reply draft locally.");
          }}
          onSaveDraft={() => setNotice("The visible queue rows are already saved in the local X queue.")}
          onSchedule={() => {
            void refresh();
            setNotice("Schedule checked. Posting is controlled by the current X mode gate; this button did not send anything.");
          }}
        />
        <div className="flex min-w-0 flex-col gap-3.5">
          <TweetStats account={state.mode.activeSender} rows={statsRows} />
          <ScheduleQueue entries={scheduledEntries} />
          <EngageQueue mentions={replies.length} entries={engageEntries} />
        </div>
      </div>
    </div>
  );
}
