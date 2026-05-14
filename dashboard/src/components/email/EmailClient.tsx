"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { Button, Input } from "@/components/ui/primitives";
import { EmailList } from "./EmailList";
import type { EmailRowData } from "./EmailRow";
import { EmailThread, type EmailThreadData } from "./EmailThread";
import { ComposeStrip, type ComposeStripHandle } from "./ComposeStrip";
import { useEscapeKey } from "@/hooks/useEscapeKey";

export type EmailClientProps = {
  emails: EmailRowData[];
  threadMap: Record<string, EmailThreadData>;
  defaultId?: string;
  status?: { connected: boolean; account: string };
};

function buildForwardBody(thread: EmailThreadData): string {
  const last = thread.messages[thread.messages.length - 1];
  if (!last) return "";
  const bodyText = typeof last.body === "string" ? last.body : "";
  const dateText = last.meta || thread.startedAt || "";
  return [
    "",
    "",
    "---------- Forwarded message ----------",
    `From: ${last.from}`,
    `Date: ${dateText}`,
    `Subject: ${thread.subject}`,
    "",
    bodyText,
  ].join("\n");
}

export function EmailClient({
  emails,
  threadMap,
  defaultId,
  status,
}: EmailClientProps) {
  const initial = defaultId ?? emails[0]?.id ?? null;
  const [selectedId, setSelectedId] = React.useState<string | null>(initial);
  const [forwardBody, setForwardBody] = React.useState<string | null>(null);
  const [forwardTo, setForwardTo] = React.useState("");
  const [forwardError, setForwardError] = React.useState<string | null>(null);
  // M12: a slow Outlook queue POST + a quick second click on the Send
  // button (or a ⌘↩ followed by another click) would otherwise submit the
  // forward twice. We need BOTH a state flag (so ComposeStrip's button
  // visually disables on the next render) AND a ref (so the synchronous
  // re-entry guard below sees the latest value within a single tick — two
  // rapid clicks both observe `forwarding=false` until React commits the
  // state update).
  const [forwarding, setForwarding] = React.useState(false);
  const forwardingRef = React.useRef(false);

  const replyRef = React.useRef<ComposeStripHandle>(null);
  const forwardRef = React.useRef<ComposeStripHandle>(null);

  // BUG_AUDIT #070 — the forward modal lacked Escape close, dialog
  // semantics, focus trap, and focus restoration. Snapshot the
  // previously-focused element when the modal opens so we can restore
  // on close.
  const forwardPrevFocusRef = React.useRef<Element | null>(null);
  const closeForwardModal = React.useCallback(() => {
    setForwardBody(null);
    setForwardTo("");
    setForwardError(null);
  }, []);
  useEscapeKey(closeForwardModal, { active: forwardBody !== null });
  React.useEffect(() => {
    if (forwardBody === null) {
      // Restore focus on close.
      const prev = forwardPrevFocusRef.current;
      if (prev instanceof HTMLElement) {
        try {
          prev.focus();
        } catch {
          /* ignore */
        }
      }
      forwardPrevFocusRef.current = null;
      return;
    }
    forwardPrevFocusRef.current =
      typeof document !== "undefined" ? document.activeElement : null;
  }, [forwardBody]);

  const thread = selectedId ? (threadMap[selectedId] ?? null) : null;

  // r / f hot-keys: r focuses the reply ComposeStrip; f opens a new compose
  // pre-populated with the forwarded message body. Both no-op when an input,
  // textarea, or contenteditable element is focused.
  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const tag =
        target && typeof target.tagName === "string"
          ? target.tagName.toLowerCase()
          : "";
      // Also exclude <select> so the browser's native type-ahead (e.g.
      // pressing "f" to jump to an option starting with f) keeps
      // working when a user happens to be in a dropdown.
      const editing =
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        Boolean(target && target.isContentEditable);
      if (editing) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!thread) return;
      if (e.key === "r") {
        e.preventDefault();
        replyRef.current?.focus();
      } else if (e.key === "f") {
        e.preventDefault();
        setForwardBody(buildForwardBody(thread));
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [thread]);

  React.useEffect(() => {
    if (forwardBody !== null) {
      // wait a frame for the modal compose to mount, then focus it
      const id = window.setTimeout(() => forwardRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [forwardBody]);

  // Validate recipients client-side so the Send button can't submit `to: []`
  // and quietly close the modal. Tolerate comma/semicolon/whitespace
  // separators and run an email-shape regex on each value.
  async function sendForward(body: string) {
    // M12: top-of-function re-entry guard. ComposeStrip's primary button
    // disables on `disabled` prop, but the modal also accepts ⌘↩ from the
    // textarea, AND two rapid clicks fire in the same React tick before
    // setForwarding(true) is committed. The ref is the synchronous
    // truth; setForwarding only feeds the visual disabled state.
    if (forwardingRef.current) return;
    forwardingRef.current = true;
    setForwarding(true);
    setForwardError(null);
    const recipients = forwardTo
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (recipients.length === 0) {
      setForwardError("Enter at least one recipient email address.");
      forwardingRef.current = false;
      setForwarding(false);
      return;
    }
    const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const bad = recipients.filter((r) => !EMAIL_RE.test(r));
    if (bad.length > 0) {
      setForwardError(`invalid email${bad.length > 1 ? "s" : ""}: ${bad.join(", ")}`);
      forwardingRef.current = false;
      setForwarding(false);
      return;
    }
    try {
      const r = await fetch("/api/channels/email/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: recipients,
          subject: thread ? `Fwd: ${thread.subject}` : "Fwd:",
          body,
        }),
      });
      if (!r.ok) {
        const j = (await r.json().catch(() => ({}))) as { error?: string };
        setForwardError(j.error ?? `HTTP ${r.status}`);
        return;
      }
      // Success — clear state.
      setForwardTo("");
      setForwardBody(null);
    } catch (err) {
      setForwardError((err as Error).message);
    } finally {
      forwardingRef.current = false;
      setForwarding(false);
    }
  }

  const account = status?.account ?? "local Outlook bridge";
  const connected = status?.connected ?? false;

  return (
    <div className="bg-surface min-h-full">
      <div className="flex items-center justify-between border-b-2 border-ink bg-surface-2 px-7 py-3.5">
        <div className="text-sm text-ink-soft">
          workspace / <span className="text-ink font-bold">Email</span>
        </div>
        <div className="flex items-center gap-2">
          <Pill variant={connected ? "ok" : "err"}>
            outlook · {connected ? "configured" : "status unknown"} · {account}
          </Pill>
          <Button variant="ghost" size="sm">
            Templates
          </Button>
          <Button variant="primary" size="sm">
            + Compose
          </Button>
        </div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr] h-[720px]">
        <div className="border-r-2 border-ink overflow-hidden">
          <EmailList
            emails={emails}
            selectedId={selectedId}
            onSelect={setSelectedId}
          />
        </div>
        <div className="overflow-hidden">
          <EmailThread thread={thread} composeRef={replyRef} />
        </div>
      </div>

      {forwardBody !== null ? (
        // BUG_AUDIT #070 — explicit dialog semantics so screen readers
        // and keyboard users recognize this overlay as a modal. The
        // Escape close + focus restoration is wired via useEscapeKey
        // and the forwardPrevFocusRef effect above. Clicking the
        // backdrop also closes.
        <div
          data-testid="email-forward-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="email-forward-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/60 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeForwardModal();
          }}
        >
          <div className="w-full max-w-2xl bg-surface border-2 border-ink shadow-brut p-4">
            <div className="flex items-center justify-between mb-3">
              <div id="email-forward-title" className="font-bold text-ink">
                Forward message
              </div>
              <Button size="sm" variant="ghost" onClick={closeForwardModal}>
                Close
              </Button>
            </div>
            <div className="mb-3">
              <label className="block text-[11px] font-mono uppercase tracking-wider text-ink-soft mb-1">
                To
              </label>
              <Input
                value={forwardTo}
                onChange={(e) => {
                  setForwardTo(e.target.value);
                  if (forwardError) setForwardError(null);
                }}
                placeholder="alice@example.com, bob@example.com"
                aria-label="Forward recipients"
                data-testid="email-forward-to"
              />
              {forwardError ? (
                <div
                  data-testid="email-forward-error"
                  className="mt-2 text-xs text-err font-mono"
                >
                  {forwardError}
                </div>
              ) : null}
            </div>
            <ComposeStrip
              ref={forwardRef}
              placeholder="Forwarded message body…"
              aiSuggestion="// forwarded message · enter recipient(s) above + send via Outlook"
              initialBody={forwardBody}
              disabled={forwarding}
              onSend={sendForward}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
