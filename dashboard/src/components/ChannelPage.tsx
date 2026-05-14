"use client";

import * as React from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Button,
  Input,
  Textarea,
  Separator,
  StatusDot,
  ScrollArea,
} from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { cn, fmtRelative } from "@/lib/utils";
import { Sparkles, Send, Plus, RefreshCcw, Inbox } from "lucide-react";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

export interface ChannelConfig {
  channel: "x" | "linkedin" | "email";
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  accent: "sky" | "indigo" | "emerald";
  vendors: { id: string; label: string; status: "active" | "ready" | "soon" | "manual" }[];
  recipientLabel: string;
  recipientPlaceholder: string;
  composeLabel: string;
  composePlaceholder: string;
  maxChars?: number;
  helpers: { id: string; label: string }[];
  hasSubject?: boolean;
}

interface QueueItem {
  id: string;
  recipient: string;
  subject?: string;
  body: string;
  vendor: string;
  scheduledFor?: string;
  status: "queued" | "sent" | "error";
  createdAt: string;
  /** BUG-A4-10: optional sentAt so the today-counter can prefer it. */
  sentAt?: string;
}

interface XTopic {
  id: string;
  topic: string;
}

type XMode = "draft_only" | "approval" | "auto_post";
type XPipeline = "posts" | "replies";

interface XModeState {
  posts: XMode;
  replies: XMode;
}

const STATUS_VARIANT: Record<QueueItem["status"], "ok" | "err" | "default"> = {
  sent: "ok",
  error: "err",
  queued: "default",
};

const ACCENT: Record<ChannelConfig["accent"], { ring: string; text: string; glow: string }> =
  {
    sky: {
      ring: "ring-sky-500/30",
      text: "text-sky-400",
      glow: "shadow-sky-500/20",
    },
    indigo: {
      ring: "ring-indigo-500/30",
      text: "text-indigo-400",
      glow: "shadow-indigo-500/20",
    },
    emerald: {
      ring: "ring-emerald-500/30",
      text: "text-emerald-400",
      glow: "shadow-emerald-500/20",
    },
  };

export function ChannelPage({ config }: { config: ChannelConfig }) {
  const accent = ACCENT[config.accent];
  const [vendor, setVendor] = React.useState(config.vendors[0]?.id ?? "manual");
  const [recipient, setRecipient] = React.useState("");
  const [subject, setSubject] = React.useState("");
  const [body, setBody] = React.useState("");
  const [drafting, setDrafting] = React.useState<string | null>(null);
  const [queue, setQueue] = React.useState<QueueItem[]>([]);
  const [sent, setSent] = React.useState<QueueItem[]>([]);
  const [tab, setTab] = React.useState<"queue" | "sent">("queue");
  const [busy, setBusy] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);
  // Track the dismiss timer so a new toast cancels the previous one and unmount cleans up.
  const toastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = React.useCallback((msg: string, ms = 3000) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, ms);
  }, []);
  React.useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Versioned refresh: discard responses for stale calls so a slow
  // background poll started before a mutation can't land its result on top
  // of the fresher post-mutation state and revert the visible queue/sent.
  // pauseWhenHidden=true matches the prior `document.hidden` skip, but
  // additionally cancels the interval entirely while the tab is hidden.
  const { refresh } = useAbortablePoll<{ queue: QueueItem[]; sent: QueueItem[] } | null>({
    fetcher: async (signal) => {
      const r = await fetch(`/api/channels/${config.channel}/queue`, {
        cache: "no-store",
        signal,
      });
      if (!r.ok) return null;
      const j = await r.json();
      return {
        queue: Array.isArray(j.queue) ? (j.queue as QueueItem[]) : [],
        sent: Array.isArray(j.sent) ? (j.sent as QueueItem[]) : [],
      };
    },
    intervalMs: 8000,
    pauseWhenHidden: true,
    deps: [config.channel],
    onSuccess: (j) => {
      if (!j) return;
      setQueue(j.queue);
      setSent(j.sent);
    },
  });

  const charCount = body.length + (subject ? subject.length + 2 : 0);
  const overLimit =
    typeof config.maxChars === "number" && charCount > config.maxChars;
  const invalidBeforeSubmit = overLimit || !body.trim();

  async function runHelper(helperId: string) {
    setDrafting(helperId);
    try {
      const prompt = buildHelperPrompt(config, helperId, {
        recipient,
        subject,
        body,
      });
      const r = await fetch(`/api/channels/${config.channel}/draft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ helper: helperId, prompt }),
      });
      if (!r.ok) throw new Error(`draft ${r.status}`);
      const j = await r.json();
      if (typeof j.subject === "string" && config.hasSubject) setSubject(j.subject);
      if (typeof j.body === "string") setBody(j.body);
      showToast(`drafted via ${helperId}`);
    } catch (err) {
      showToast(`draft failed: ${(err as Error).message}`);
    } finally {
      setDrafting(null);
    }
  }

  async function enqueue() {
    if (!recipient.trim() && config.channel !== "x") {
      showToast("recipient required", 2500);
      return;
    }
    if (!body.trim()) {
      showToast("body required", 2500);
      return;
    }
    if (overLimit) {
      showToast(`over ${config.maxChars}-char limit`, 2500);
      return;
    }
    setBusy(true);
    try {
      const r = await fetch(`/api/channels/${config.channel}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: recipient.trim(),
          subject: subject.trim() || undefined,
          body: body.trim(),
          vendor,
        }),
      });
      if (!r.ok) throw new Error(`queue ${r.status}`);
      setRecipient("");
      setSubject("");
      setBody("");
      showToast("queued");
      await refresh();
    } catch (err) {
      showToast(`queue failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function sendItem(id: string) {
    setBusy(true);
    try {
      const r = await fetch(`/api/channels/${config.channel}/queue`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action: "send" }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `send ${r.status}`);
      showToast(j?.message ?? "marked sent");
      await refresh();
    } catch (err) {
      showToast(`send failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-4">
          <div
            className={cn(
              "h-12 w-12 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center ring-1",
              accent.ring,
              accent.text,
            )}
          >
            {config.icon}
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-100">
              {config.title}
            </h1>
            <p className="text-sm text-zinc-400 mt-1 max-w-xl">
              {config.subtitle}
            </p>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={refresh}>
          <RefreshCcw className="h-3.5 w-3.5" /> Refresh
        </Button>
      </header>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatusTile
          label="Vendor"
          value={config.vendors.find((v) => v.id === vendor)?.label ?? vendor}
          status={
            ["active", "ready"].includes(config.vendors.find((v) => v.id === vendor)?.status ?? "")
              ? "ok"
              : "warn"
          }
        />
        <StatusTile label="Queued" value={String(queue.length)} status="ok" />
        <StatusTile label="Sent today" value={String(sentToday(sent))} status="ok" />
        <StatusTile
          label="Rate limit"
          value="not wired"
          status="warn"
        />
      </div>

      {config.channel === "x" && <XWorkflowPanel />}

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-3">
          <CardHeader>
            <CardTitle>Compose</CardTitle>
            <Pill
              variant={overLimit ? "err" : "default"}
              className="ml-auto"
            >
              {charCount}
              {config.maxChars ? ` / ${config.maxChars}` : ""}
            </Pill>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-zinc-500 uppercase tracking-wide">
                  {config.recipientLabel}
                </label>
                <Input
                  value={recipient}
                  onChange={(e) => setRecipient(e.target.value)}
                  placeholder={config.recipientPlaceholder}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-zinc-500 uppercase tracking-wide">
                  Vendor
                </label>
                <select
                  value={vendor}
                  onChange={(e) => setVendor(e.target.value)}
                  className="flex h-9 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 text-sm text-zinc-100"
                >
                  {config.vendors.map((v) => (
                    <option
                      key={v.id}
                      value={v.id}
                      disabled={v.status === "soon"}
                    >
                      {v.label}
                      {v.status === "soon" ? " — soon" : ""}
                      {v.status === "manual" ? " (manual send)" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {config.hasSubject && (
              <div className="space-y-1">
                <label className="text-xs text-zinc-500 uppercase tracking-wide">
                  Subject
                </label>
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Subject line"
                />
              </div>
            )}

            <div className="space-y-1">
              <label className="text-xs text-zinc-500 uppercase tracking-wide">
                {config.composeLabel}
              </label>
              <Textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder={config.composePlaceholder}
                className="min-h-[180px] font-mono text-[13px] leading-relaxed"
              />
            </div>

            <Separator />

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-zinc-500 mr-1">AI helpers:</span>
              {config.helpers.map((h) => (
                <Button
                  key={h.id}
                  variant="ghost"
                  size="sm"
                  disabled={drafting !== null}
                  onClick={() => runHelper(h.id)}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {drafting === h.id ? "drafting…" : h.label}
                </Button>
              ))}
              <div className="flex-1" />
              <Button
                onClick={enqueue}
                disabled={busy || invalidBeforeSubmit}
                aria-disabled={busy || invalidBeforeSubmit}
                className={cn(
                  "shadow-md",
                  accent.glow,
                  invalidBeforeSubmit && !busy ? "opacity-50" : undefined,
                )}
              >
                <Plus className="h-3.5 w-3.5" /> Queue
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-3">
              {/* E1-4: wrap in role="tablist" with proper tab semantics */}
              <div role="tablist" aria-label="Queue and sent" className="flex items-center gap-3">
                <button
                  role="tab"
                  aria-selected={tab === "queue"}
                  tabIndex={tab === "queue" ? 0 : -1}
                  onClick={() => setTab("queue")}
                  className={cn(
                    "transition-colors",
                    tab === "queue" ? "text-zinc-100" : "text-zinc-500",
                  )}
                >
                  Queue ({queue.length})
                </button>
                <span className="text-zinc-700" aria-hidden="true">·</span>
                <button
                  role="tab"
                  aria-selected={tab === "sent"}
                  tabIndex={tab === "sent" ? 0 : -1}
                  onClick={() => setTab("sent")}
                  className={cn(
                    "transition-colors",
                    tab === "sent" ? "text-zinc-100" : "text-zinc-500",
                  )}
                >
                  Sent ({sent.length})
                </button>
              </div>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <ScrollArea className="max-h-[420px]">
              <div className="px-4 pb-4 space-y-2">
                {(tab === "queue" ? queue : sent).map((item) => (
                  <div
                    /* E1-5: prefix key with current tab so id collisions across queue/sent buckets don't reuse stale DOM */
                    key={`${tab}:${item.id}`}
                    className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 hover:border-zinc-700 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-mono text-zinc-400 truncate">
                        {item.recipient || "—"}
                      </span>
                      <Pill variant={STATUS_VARIANT[item.status]}>{item.status}</Pill>
                    </div>
                    {item.subject && (
                      <div className="text-xs text-zinc-300 font-medium truncate mb-1">
                        {item.subject}
                      </div>
                    )}
                    <div className="text-xs text-zinc-400 line-clamp-3">
                      {item.body}
                    </div>
                    <div className="flex items-center justify-between mt-2">
                      <span className="text-[10px] text-zinc-600 uppercase tracking-wide">
                        {fmtRelative(item.createdAt)} · {item.vendor}
                      </span>
                      {tab === "queue" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => sendItem(item.id)}
                          disabled={busy}
                        >
                          <Send className="h-3 w-3" /> Send
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {(tab === "queue" ? queue : sent).length === 0 && (
                  <div className="text-center text-xs text-zinc-500 py-10">
                    <Inbox className="h-6 w-6 mx-auto mb-2 opacity-40" />
                    nothing here yet
                  </div>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
      </div>

      {toast && (
        <div className="fixed bottom-6 right-6 px-4 py-2 rounded-lg bg-zinc-900 border border-zinc-700 text-sm text-zinc-100 shadow-2xl z-50">
          {toast}
        </div>
      )}
    </div>
  );
}

const MODE_LABELS: Record<XMode, string> = {
  draft_only: "Manual",
  approval: "Approval",
  auto_post: "Auto",
};

function XWorkflowPanel() {
  const [topics, setTopics] = React.useState<XTopic[]>([]);
  const [topicsState, setTopicsState] = React.useState("loading topics");
  const [mode, setMode] = React.useState<XModeState>({
    posts: "draft_only",
    replies: "draft_only",
  });
  const [modeError, setModeError] = React.useState("");
  const [savingMode, setSavingMode] = React.useState<string | null>(null);
  const [replyUrl, setReplyUrl] = React.useState("");
  const [replyDraft, setReplyDraft] = React.useState("");
  const [replyError, setReplyError] = React.useState("");
  const [replyBusy, setReplyBusy] = React.useState(false);

  const loadTopics = React.useCallback(async () => {
    setTopicsState("loading topics");
    try {
      const r = await fetch("/api/channels/x/topics", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `topics ${r.status}`);
      const next = Array.isArray(j.topics)
        ? j.topics.filter((item: unknown): item is XTopic => {
            if (!item || typeof item !== "object") return false;
            const candidate = item as Record<string, unknown>;
            return typeof candidate.id === "string" && typeof candidate.topic === "string";
          })
        : [];
      setTopics(next);
      setTopicsState(next.length ? `${next.length} topics` : "no topics");
    } catch (err) {
      setTopicsState(`topics failed: ${(err as Error).message}`);
    }
  }, []);

  const loadMode = React.useCallback(async () => {
    try {
      const r = await fetch("/api/channels/x/mode", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `mode ${r.status}`);
      // E1-3: validate each pipeline independently. If only one is
      // returned, apply it and keep the prior value for the other rather
      // than discarding the entire response when a partial config lands.
      if (j.mode && (j.mode.posts || j.mode.replies)) {
        setMode((prev) => ({
          posts: j.mode.posts ?? prev.posts,
          replies: j.mode.replies ?? prev.replies,
        }));
      }
      setModeError("");
    } catch (err) {
      setModeError(`mode failed: ${(err as Error).message}`);
    }
  }, []);

  React.useEffect(() => {
    void loadTopics();
    void loadMode();
  }, [loadMode, loadTopics]);

  async function updateMode(pipeline: XPipeline, nextMode: XMode) {
    setSavingMode(`${pipeline}:${nextMode}`);
    setModeError("");
    try {
      const r = await fetch("/api/channels/x/mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pipeline, mode: nextMode }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `mode ${r.status}`);
      // E1-3: same per-pipeline merge as loadMode.
      if (j.mode && (j.mode.posts || j.mode.replies)) {
        setMode((prev) => ({
          posts: j.mode.posts ?? prev.posts,
          replies: j.mode.replies ?? prev.replies,
        }));
      }
    } catch (err) {
      setModeError(`mode failed: ${(err as Error).message}`);
    } finally {
      setSavingMode(null);
    }
  }

  async function generateReply() {
    const trimmed = replyUrl.trim();
    if (!trimmed) return;
    setReplyBusy(true);
    setReplyDraft("");
    setReplyError("");
    // E1-7: validate URL & restrict to x.com / twitter.com hosts before posting.
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== "x.com" && host !== "twitter.com") {
        setReplyBusy(false);
        setReplyError("Only x.com or twitter.com URLs are accepted.");
        return;
      }
    } catch {
      setReplyBusy(false);
      setReplyError("Enter a valid x.com or twitter.com URL.");
      return;
    }
    try {
      const r = await fetch("/api/channels/x/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: trimmed }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `reply ${r.status}`);
      setReplyDraft(typeof j.draft === "string" ? j.draft : "(draft created)");
    } catch (err) {
      setReplyError((err as Error).message);
    } finally {
      setReplyBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>X workflow</CardTitle>
        <Pill variant={topics.length ? "ok" : "default"}>{topicsState}</Pill>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <div className="text-xs text-zinc-500 uppercase tracking-wide">
            Topics
          </div>
          <div className="flex flex-wrap gap-2">
            {topics.map((item) => (
              <Pill key={item.id} variant="default">
                {item.topic}
              </Pill>
            ))}
            {topics.length === 0 && (
              <span className="text-xs text-zinc-500">{topicsState}</span>
            )}
          </div>
        </div>

        <Separator />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {(["posts", "replies"] as const).map((pipeline) => (
            <div key={pipeline} className="space-y-2">
              <div className="text-xs text-zinc-500 uppercase tracking-wide">
                {pipeline} mode
              </div>
              <div className="flex flex-wrap gap-2">
                {(["draft_only", "approval", "auto_post"] as const).map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="sm"
                    variant={mode[pipeline] === m ? "default" : "ghost"}
                    disabled={savingMode !== null}
                    onClick={() => void updateMode(pipeline, m)}
                  >
                    {savingMode === `${pipeline}:${m}` ? "Saving" : MODE_LABELS[m]}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
        {modeError && <div className="text-xs text-red-400">{modeError}</div>}

        <Separator />

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-2">
          <div className="space-y-1">
            <label className="text-xs text-zinc-500 uppercase tracking-wide">
              Reply draft URL
            </label>
            <Input
              value={replyUrl}
              onChange={(e) => setReplyUrl(e.target.value)}
              placeholder="https://x.com/username/status/1234567890123456789"
            />
          </div>
          <div className="flex items-end">
            <Button
              type="button"
              onClick={() => void generateReply()}
              disabled={replyBusy || !replyUrl.trim()}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {replyBusy ? "Generating" : "Generate"}
            </Button>
          </div>
        </div>
        {(replyDraft || replyError) && (
          <div
            className={cn(
              "rounded-lg border p-3 text-sm whitespace-pre-wrap",
              replyError
                ? "border-red-500/30 bg-red-950/20 text-red-300"
                : "border-zinc-800 bg-zinc-900/50 text-zinc-200",
            )}
          >
            {replyError || replyDraft}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function StatusTile({
  label,
  value,
  status,
}: {
  label: string;
  value: string;
  status: "ok" | "warn" | "error";
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 flex items-center justify-between">
      <div>
        <div className="text-[10px] uppercase tracking-wide text-zinc-500">
          {label}
        </div>
        <div className="text-sm font-medium text-zinc-100 mt-0.5 truncate max-w-[160px]">
          {value}
        </div>
      </div>
      <StatusDot status={status} />
    </div>
  );
}

function sentToday(items: QueueItem[]): number {
  // previously compared `createdAt.startsWith(<UTC YYYY-MM-DD>)`.
  // That had two errors: (a) it used createdAt instead of sentAt, so a
  // post queued yesterday but sent today wasn't counted; (b) it used
  // UTC date for the comparison, which crosses local midnight at the
  // wrong time. Use sentAt + the user's local-day boundary.
  const startOfLocalDay = new Date();
  startOfLocalDay.setHours(0, 0, 0, 0);
  const since = startOfLocalDay.getTime();
  // E1-6: also enforce an upper bound so future-dated `sentAt` values
  // (clock skew or scheduled-for-tomorrow rows) don't inflate today.
  const endOfLocalDay = new Date(startOfLocalDay);
  endOfLocalDay.setHours(24, 0, 0, 0);
  const until = endOfLocalDay.getTime();
  return items.filter((i) => {
    const ts = i.sentAt ?? i.createdAt ?? null;
    if (!ts) return false;
    const t = Date.parse(ts);
    return Number.isFinite(t) && t >= since && t < until;
  }).length;
}

function buildHelperPrompt(
  cfg: ChannelConfig,
  helperId: string,
  ctx: { recipient: string; subject: string; body: string },
): string {
  const channelName =
    cfg.channel === "x" ? "X (Twitter)" : cfg.channel === "linkedin" ? "LinkedIn" : "email";
  const limit = cfg.maxChars ? `Max ${cfg.maxChars} chars total. ` : "";
  switch (helperId) {
    case "draft-cold":
      return `Write a concise cold-outreach ${channelName} message to ${ctx.recipient || "the recipient"}. ${limit}Be friendly, specific, and lead with one concrete reason for reaching out. Output JSON: {"subject"?: "...", "body": "..."}.`;
    case "draft-followup":
      return `Write a friendly follow-up ${channelName} message. Context: ${ctx.body || "(no prior message)"}. ${limit}Output JSON: {"subject"?: "...", "body": "..."}.`;
    case "draft-thread":
      return `Write a 3-5 tweet thread for X about: ${ctx.body || ctx.subject || "(topic)"}. Each tweet under 270 chars, separated by "---". Output JSON: {"body": "..."}.`;
    case "draft-tighten":
      return `Tighten the following ${channelName} message — remove fluff, keep the meaning, ${limit}stay friendly:\n\n${ctx.body}\n\nOutput JSON: {"subject"?: "...", "body": "..."}.`;
    case "draft-summary":
      return `Write a short ${channelName} post summarizing this:\n\n${ctx.body}\n\n${limit}Output JSON: {"body": "..."}.`;
    default:
      return `Help draft a ${channelName} message. Context: ${JSON.stringify(ctx)}.`;
  }
}
