"use client";

import * as React from "react";
import { Send, Bot, User as UserIcon, Wrench, CheckCircle2, XCircle } from "lucide-react";
import {
  Button,
  Card,
  Textarea,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { ChatMessage } from "@/lib/types";

interface ToolCall {
  id: string;
  name: string;
  args: string;
  result?: string;
  ok?: boolean;
}

interface ChatTurn extends ChatMessage {
  tools?: ToolCall[];
}

function nowIso() {
  return new Date().toISOString();
}

// BUG_AUDIT #098 — MEDIA marker is an untrusted file fetch sink. Previously
// any `MEDIA:<path>` line in chat content (which can come from the model or
// from a tool) became `<img src="/api/file?path=…">` with NO restriction —
// `MEDIA:/etc/passwd` would tell the server to fetch and surface that file.
//
// We now allow only:
//   - opaque server-issued media ids matching MEDIA_ID_RE (alphanumeric,
//     dashes, underscores, and dots — typical of UUIDs / hash-named blobs),
//     rendered against the dedicated `/api/media/<id>` endpoint that
//     resolves them through the trusted attachment table; OR
//   - relative paths under MEDIA_PATH_PREFIX (the conventional
//     "/openclaw/media/..." attachment store).
//
// Anything else (absolute paths, `..` traversal, schemes, query strings) is
// rendered as plain text instead of as an image fetch.
const MEDIA_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MEDIA_PATH_PREFIX = "/openclaw/media/";
function isAllowedMediaToken(p: string): "id" | "path" | null {
  if (!p) return null;
  if (p.length > 512) return null;
  // No scheme, no traversal, no query/fragment.
  if (p.includes("..")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null;
  if (p.includes("?") || p.includes("#")) return null;
  if (p.includes("\0") || p.includes("\\")) return null;
  if (MEDIA_ID_RE.test(p)) return "id";
  if (p.startsWith(MEDIA_PATH_PREFIX)) {
    const rest = p.slice(MEDIA_PATH_PREFIX.length);
    if (rest.length === 0) return null;
    if (rest.includes("..")) return null;
    return "path";
  }
  return null;
}

function renderContent(content: string) {
  // Split lines and detect MEDIA:<id-or-path> markers
  const parts: React.ReactNode[] = [];
  const lines = content.split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^MEDIA:(.+)$/);
    if (m) {
      const p = m[1].trim();
      const kind = isAllowedMediaToken(p);
      if (kind === "id") {
        parts.push(
          <img
            key={`media-${i}`}
            src={`/api/media/${encodeURIComponent(p)}`}
            alt="media"
            className="my-2 max-w-full rounded-md border border-zinc-800 bg-zinc-900"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
            }}
          />,
        );
      } else if (kind === "path") {
        parts.push(
          <img
            key={`media-${i}`}
            src={`/api/file?path=${encodeURIComponent(p)}`}
            alt="media"
            className="my-2 max-w-full rounded-md border border-zinc-800 bg-zinc-900"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.visibility = "hidden";
            }}
          />,
        );
      } else {
        // Untrusted — render as plain text so the user can see the marker
        // but the server is not asked to read whatever path the model
        // dreamed up.
        parts.push(
          <span key={`t-${i}`}>
            {line}
            {i < lines.length - 1 ? "\n" : ""}
          </span>,
        );
      }
    } else {
      parts.push(
        <span key={`t-${i}`}>
          {line}
          {i < lines.length - 1 ? "\n" : ""}
        </span>,
      );
    }
  });
  return parts;
}

// Exported for tests (BUG_AUDIT #098 regression coverage).
export { isAllowedMediaToken as __isAllowedMediaToken };

type Brain = "qwen" | "bedrock";
const BRAIN_STORAGE_KEY = "openclaw-brain";

const BRAIN_LABEL: Record<Brain, string> = {
  bedrock: "Claude Sonnet 4.6",
  qwen: "Qwen 72B",
};

export function ChatPanel({
  className,
  brain: brainProp,
}: {
  className?: string;
  /** Optional override — when provided, the parent (e.g. CommandBar's
   * engine chip selector) controls the brain. The internal selector
   * still appears but defers to the prop. */
  brain?: Brain;
}) {
  const [messages, setMessages] = React.useState<ChatTurn[]>([]);
  const [input, setInput] = React.useState("");
  const [streaming, setStreaming] = React.useState(false);
  // SSR uses the default; rehydrate from localStorage in a mount-only effect to avoid hydration mismatch.
  const [brainState, setBrain] = React.useState<Brain>("bedrock");
  const brain = brainProp ?? brainState;
  const [sessionId, setSessionId] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    if (brainProp === undefined) {
      const saved = window.localStorage.getItem(BRAIN_STORAGE_KEY);
      if (saved === "qwen" || saved === "bedrock") setBrain(saved);
    }
    const persistedSession = window.localStorage.getItem(
      "openclaw-chat-session",
    );
    if (persistedSession) setSessionId(persistedSession);
  }, [brainProp]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  // Pin to bottom only when the user is already there; otherwise streaming tokens won't scroll-jack.
  const stickToBottomRef = React.useRef(true);

  React.useEffect(() => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(BRAIN_STORAGE_KEY, brain);
    }
  }, [brain]);

  React.useEffect(() => {
    if (!sessionId) return;
    if (typeof window !== "undefined") {
      window.localStorage.setItem("openclaw-chat-session", sessionId);
    }
  }, [sessionId]);

  // Hydrate the panel from disk-backed session history. Re-fires whenever
  // sessionId transitions to a new server-assigned id (e.g. first message
  // creates a session and the server emits `j.session`), but tracks which
  // ids have already been hydrated so we don't repeatedly overwrite local
  // state during the same session.
  const hydratedRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    if (!sessionId) return;
    if (hydratedRef.current.has(sessionId)) return;
    // don't overwrite the in-progress message list while a
    // stream is active. The hydration fetch races with the SSE stream;
    // if hydration returns BEFORE the assistant turn is persisted, the
    // returned history lacks the in-flight assistant entry, and later
    // token handlers (which require `messages[messages.length-1].role
    // === "assistant"`) silently drop tokens. Defer hydration until the
    // stream completes — the next render of this effect will pick it up.
    if (streaming) return;
    // Don't add to hydratedRef yet — only mark this session hydrated AFTER
    // the fetch + setMessages succeeds. Previously a transient 401/500/abort
    // permanently blocked re-hydration of the same session id within this
    // component lifetime.
    const ctrl = new AbortController();
    // E1-1: snapshot the local message count at hydration start; if the
    // user has produced any local messages between the streaming-end and
    // the hydration response landing, do NOT overwrite them. We only
    // hydrate when the local view is genuinely empty.
    const localCountAtStart = messages.length;
    void (async () => {
      try {
        const r = await fetch(
          `/api/chat/history?sessionId=${encodeURIComponent(sessionId)}&limit=200`,
          { signal: ctrl.signal },
        );
        if (!r.ok) return;
        const j = (await r.json()) as { messages?: ChatMessage[] };
        if (ctrl.signal.aborted) return;
        if (Array.isArray(j.messages) && j.messages.length > 0) {
          setMessages((prev) => {
            // If the user has added messages locally since hydration began
            // (or the list was already non-empty when we started), do not
            // clobber. Only replace when local view is still empty.
            if (prev.length > localCountAtStart || prev.length > 0) {
              return prev;
            }
            return j.messages!
              .filter((m) => m.role === "user" || m.role === "assistant")
              .map((m) => ({
                role: m.role,
                content: m.content,
                timestamp: m.timestamp ?? nowIso(),
              }));
          });
        }
        // Mark hydrated only on success (covers both populated and empty
        // session — both are valid completed loads).
        hydratedRef.current.add(sessionId);
      } catch {
        /* ignore (including AbortError) — leave hydratedRef so the next
           effect run can retry. */
      }
    })();
    return () => {
      ctrl.abort();
    };
  }, [sessionId, streaming]);

  // Abort any in-flight stream when the panel unmounts. Without this, the
  // server-side fetch keeps running (LLM tokens still being charged) and
  // setMessages fires on an unmounted component.
  const sendAbortRef = React.useRef<AbortController | null>(null);
  // L2: track mount status so the `finally` clause in `send` doesn't call
  // setStreaming(false) on an unmounted component (the abort cancels the
  // network read but the awaiting code still reaches `finally`).
  const isMountedRef = React.useRef(true);
  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      sendAbortRef.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Only autoscroll when the user is already near the bottom. Once they
    // scroll up, we leave them be until they scroll back to the bottom.
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickToBottomRef.current = distanceFromBottom < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  async function send() {
    // E1-2: rely solely on controlled `input` state — no ref fallback.
    const text = input.trim();
    if (!text || streaming) return;
    const userMsg: ChatMessage = {
      role: "user",
      content: text,
      timestamp: nowIso(),
    };
    const history = [...messages];
    setMessages((prev) => [
      ...prev,
      userMsg,
      { role: "assistant", content: "", timestamp: nowIso() },
    ]);
    setInput("");
    // E1-2: do NOT mutate inputRef.current.value — Textarea is controlled.
    setStreaming(true);

    // Abort any prior stream before starting a new one (e.g. user spam-sends).
    sendAbortRef.current?.abort();
    const ctrl = new AbortController();
    sendAbortRef.current = ctrl;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: text,
          history,
          brain,
          sessionId: sessionId ?? undefined,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`chat http ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let done = false;
      while (!done) {
        const r = await reader.read();
        done = r.done;
        if (r.value) {
          buf += decoder.decode(r.value, { stream: true });
          // Parse SSE frames
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const lines = frame.split("\n");
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trimStart();
              if (data === "[DONE]") {
                done = true;
                break;
              }
              try {
                const j = JSON.parse(data);
                if (typeof j === "object" && j !== null) {
                  // session: server-assigned id for disk-backed transcript
                  if (typeof j.session === "string" && j.session !== sessionId) {
                    setSessionId(j.session);
                    continue;
                  }
                  // tool_start: append a pending tool chip on the assistant turn
                  if (j.tool_start) {
                    const ts = j.tool_start as { id: string; name: string; args: string };
                    setMessages((prev) => {
                      const next = [...prev];
                      const last = next[next.length - 1];
                      if (last && last.role === "assistant") {
                        const tools = last.tools ? [...last.tools] : [];
                        tools.push({ id: ts.id, name: ts.name, args: ts.args });
                        next[next.length - 1] = { ...last, tools };
                      }
                      return next;
                    });
                    continue;
                  }
                  if (j.tool_result) {
                    const tr = j.tool_result as { id: string; name: string; result: string };
                    let ok: boolean | undefined;
                    try {
                      const parsed = JSON.parse(tr.result);
                      ok = typeof parsed.ok === "boolean" ? parsed.ok : true;
                    } catch {
                      ok = undefined;
                    }
                    setMessages((prev) => {
                      const next = [...prev];
                      const last = next[next.length - 1];
                      if (last && last.role === "assistant" && last.tools) {
                        const tools = last.tools.map((t) =>
                          t.id === tr.id ? { ...t, result: tr.result, ok } : t,
                        );
                        next[next.length - 1] = { ...last, tools };
                      }
                      return next;
                    });
                    continue;
                  }
                  if (j.error) {
                    setMessages((prev) => {
                      const next = [...prev];
                      const last = next[next.length - 1];
                      if (last && last.role === "assistant") {
                        next[next.length - 1] = {
                          ...last,
                          content: (last.content || "") + `\n[error: ${j.error}]`,
                        };
                      }
                      return next;
                    });
                    continue;
                  }
                }
                const token = typeof j === "string" ? j : (j?.token ?? "");
                if (token) {
                  setMessages((prev) => {
                    const next = [...prev];
                    const last = next[next.length - 1];
                    if (last && last.role === "assistant") {
                      next[next.length - 1] = {
                        ...last,
                        content: last.content + token,
                      };
                    }
                    return next;
                  });
                }
              } catch {
                // tolerate non-JSON, treat raw as token
                if (data) {
                  setMessages((prev) => {
                    const next = [...prev];
                    const last = next[next.length - 1];
                    if (last && last.role === "assistant") {
                      next[next.length - 1] = {
                        ...last,
                        content: last.content + data,
                      };
                    }
                    return next;
                  });
                }
              }
            }
          }
        }
      }
    } catch (err) {
      // Don't surface AbortError as a user-visible message — the user
      // intentionally cancelled (panel unmount or new send overriding old).
      const isAbort = (err as { name?: string })?.name === "AbortError";
      if (!isAbort) {
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.role === "assistant" && !last.content) {
            next[next.length - 1] = {
              ...last,
              content: `[error: ${(err as Error).message}]`,
            };
          }
          return next;
        });
      }
    } finally {
      if (sendAbortRef.current === ctrl) sendAbortRef.current = null;
      // L2: only flip streaming state if still mounted — otherwise React
      // logs "setState on unmounted" warnings when a panel unmount aborts
      // the stream mid-flight.
      if (isMountedRef.current) setStreaming(false);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <Card className={cn("flex flex-col overflow-hidden", className)}>
      <div
        ref={scrollRef}
        className="flex-1 p-4 overflow-y-auto"
      >
        {messages.length === 0 ? (
          <div className="h-full flex items-center justify-center text-sm text-zinc-500">
            Ask OpenClaw anything — it has context on your local sessions and
            knowledge graph.
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {messages.map((m, i) => (
              <div
                key={i}
                className={cn(
                  "flex gap-3",
                  m.role === "user" ? "justify-end" : "justify-start",
                )}
              >
                {m.role === "assistant" && (
                  <div className="mt-1 h-7 w-7 shrink-0 rounded-md bg-emerald-500/15 text-emerald-300 flex items-center justify-center">
                    <Bot className="h-4 w-4" />
                  </div>
                )}
                <div
                  className={cn(
                    "max-w-[78%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm",
                    m.role === "user"
                      ? "bg-emerald-500/15 text-emerald-50 border border-emerald-500/20"
                      : "bg-zinc-900 text-zinc-100 border border-zinc-800",
                  )}
                >
                  {m.role === "assistant" && m.tools && m.tools.length > 0 && (
                    <div className="space-y-1 mb-2">
                      {m.tools.map((t) => (
                        <div
                          key={t.id}
                          className="flex items-start gap-2 text-[11px] text-zinc-300 bg-zinc-950/60 border border-zinc-800 rounded-md px-2 py-1.5 font-mono"
                        >
                          {t.result === undefined ? (
                            <Wrench className="h-3 w-3 mt-0.5 text-zinc-500 animate-pulse" />
                          ) : t.ok ? (
                            <CheckCircle2 className="h-3 w-3 mt-0.5 text-emerald-400" />
                          ) : (
                            <XCircle className="h-3 w-3 mt-0.5 text-red-400" />
                          )}
                          <div className="flex-1 min-w-0">
                            <div className="text-zinc-100">
                              <span className="text-emerald-400">{t.name}</span>
                              <span className="text-zinc-600">(</span>
                              <span className="text-zinc-400 truncate inline-block max-w-[260px] align-bottom">
                                {t.args.length > 80 ? t.args.slice(0, 80) + "…" : t.args}
                              </span>
                              <span className="text-zinc-600">)</span>
                            </div>
                            {t.result && (
                              <div className="text-zinc-500 truncate mt-0.5 max-w-[400px]">
                                {t.result.length > 120 ? t.result.slice(0, 120) + "…" : t.result}
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {renderContent(m.content || (streaming && i === messages.length - 1 ? "…" : ""))}
                </div>
                {m.role === "user" && (
                  <div className="mt-1 h-7 w-7 shrink-0 rounded-md bg-zinc-800 text-zinc-300 flex items-center justify-center">
                    <UserIcon className="h-4 w-4" />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="border-t border-zinc-800 p-3 flex items-end gap-2">
        <div className="flex flex-col gap-1.5 flex-1">
          <div className="flex items-center gap-2 text-[11px] text-zinc-500">
            {/* BUG_AUDIT #097 — programmatic label for the brain selector
                (the visual "Brain:" span was decoration only and not
                associated via htmlFor). */}
            <label htmlFor="chat-brain">Brain:</label>
            <select
              id="chat-brain"
              name="chat-brain"
              aria-label="Chat brain"
              value={brain}
              onChange={(e) => setBrain(e.target.value as Brain)}
              disabled={streaming}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500/40"
            >
              <option value="bedrock">Claude Sonnet 4.6 (Bedrock)</option>
              <option value="qwen">Qwen 72B (Lambda)</option>
            </select>
            <span className="text-zinc-600">·</span>
            <span className="text-zinc-500">{BRAIN_LABEL[brain]}</span>
          </div>
          <Textarea
            id="chat-message"
            name="chat-message"
            // BUG_AUDIT #097 — explicit accessible name for the composer
            // (placeholder text is not a substitute for a label).
            aria-label="Chat message"
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Send a message — Enter to submit, Shift+Enter for newline"
            className="min-h-[44px] max-h-40 resize-none"
          />
        </div>
        <Button onClick={() => void send()} disabled={streaming || !input.trim()} aria-label="Send message">
          <Send className="h-4 w-4" />
          Send
        </Button>
      </div>
    </Card>
  );
}
