"use client";
import * as React from "react";
import { Button, Textarea } from "@/components/ui/primitives";

export type ComposeStripHandle = {
  focus: () => void;
  setBody: (value: string) => void;
  getBody: () => string;
};

export type ThreadContext = { text: string; id?: string };

export type ComposeStripProps = {
  placeholder?: string;
  aiSuggestion?: string;
  disabled?: boolean;
  status?: string;
  initialBody?: string;
  enableAiDraft?: boolean;
  threadContext?: ThreadContext;
  onSend?: (body: string) => void | Promise<void>;
};

export const ComposeStrip = React.forwardRef<
  ComposeStripHandle,
  ComposeStripProps
>(function ComposeStrip(
  {
    placeholder = "Reply…",
    aiSuggestion = "// local draft composer · press send to hand this to Outlook",
    disabled = false,
    status,
    initialBody,
    enableAiDraft = false,
    threadContext,
    onSend,
  },
  ref,
) {
  const [body, setBody] = React.useState(initialBody ?? "");
  const [drafting, setDrafting] = React.useState(false);
  const [draftError, setDraftError] = React.useState<string | null>(null);
  const taRef = React.useRef<HTMLTextAreaElement>(null);

  const focus = React.useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    try {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch {
      // jsdom/happy-dom may not implement scrollIntoView
    }
    el.focus();
  }, []);

  React.useImperativeHandle(
    ref,
    () => ({
      focus,
      setBody: (value: string) => setBody(value),
      getBody: () => body,
    }),
    [body, focus],
  );

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        if (!disabled) void onSend?.(body);
      }
    },
    [body, disabled, onSend],
  );

  // Track the currently-viewed threadContext.id via a ref so an in-flight
  // draft request that resolves AFTER the user switched threads can be
  // discarded (M11). Without this guard, an AI draft for thread A would
  // land in the textarea while the user is reading thread B.
  //
  // M11 followup: write the ref in-render (same reasoning as M14 in
  // SessionsClient) so a same-turn thread switch followed by an immediate
  // draft response can't race the passive-effect ref update.
  const currentThreadIdRef = React.useRef<string | undefined>(threadContext?.id);
  currentThreadIdRef.current = threadContext?.id;

  const handleAiDraft = React.useCallback(async () => {
    if (!threadContext?.text || drafting) return;
    // Capture the thread id at request start so we can compare it to the
    // current id when the response lands.
    const requestedThreadId = threadContext.id;
    setDrafting(true);
    setDraftError(null);
    try {
      const r = await fetch("/api/channels/email/draft", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: requestedThreadId,
          threadText: threadContext.text,
        }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        body?: string;
        error?: string;
      };
      // Discard if the user has navigated to a different thread while the
      // draft request was in flight — otherwise the draft for thread A
      // would land in the textarea attached to thread B.
      if (currentThreadIdRef.current !== requestedThreadId) return;
      if (!r.ok) throw new Error(j.error ?? `status ${r.status}`);
      if (typeof j.body === "string" && j.body.trim()) {
        setBody(j.body);
        focus();
      }
    } catch (err) {
      // Don't surface errors against a thread the user is no longer on.
      if (currentThreadIdRef.current !== requestedThreadId) return;
      setDraftError(`Draft failed: ${(err as Error).message}`);
    } finally {
      // Drafting state is local to whichever thread context the strip is
      // currently bound to; clearing it is always safe.
      setDrafting(false);
    }
  }, [threadContext, drafting, focus]);

  return (
    <div className="bg-surface border-2 border-ink shadow-brut p-3.5">
      <div className="bg-accent text-accent-fg px-3 py-2 font-mono text-[11px] mb-2.5">
        {aiSuggestion}
      </div>
      {status ? (
        <div className="border border-ink bg-surface-2 px-3 py-2 font-mono text-[11px] mb-2.5 text-ink-soft">
          {status}
        </div>
      ) : null}
      {draftError ? (
        <div
          data-testid="ai-draft-error"
          className="border border-red-500 bg-surface-2 px-3 py-2 font-mono text-[11px] mb-2.5 text-red-500"
        >
          {draftError}
        </div>
      ) : null}
      <Textarea
        ref={taRef}
        rows={3}
        placeholder={placeholder}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      <div className="flex gap-2 mt-2.5">
        {/* BUG_AUDIT #071 — Save draft and Schedule send had no handlers
            and rendered enabled. Users clicked and nothing happened.
            Render disabled with explanatory titles and removed from the
            tab order so keyboard users don't get stuck on dead controls.
            File a follow-up to wire these when the backend is ready. */}
        <Button
          size="sm"
          variant="ghost"
          disabled
          tabIndex={-1}
          title="Save draft — coming soon"
          data-testid="compose-save-draft"
        >
          Save draft
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled
          tabIndex={-1}
          title="Schedule send — coming soon"
          data-testid="compose-schedule-send"
        >
          Schedule send
        </Button>
        {enableAiDraft && threadContext?.text ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="ai-draft-button"
            disabled={drafting || disabled}
            onClick={() => void handleAiDraft()}
          >
            {drafting ? "Drafting…" : "Draft with AI"}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="primary"
          disabled={disabled || !body.trim()}
          onClick={() => void onSend?.(body)}
        >
          Send via Outlook ⌘↩
        </Button>
      </div>
    </div>
  );
});
