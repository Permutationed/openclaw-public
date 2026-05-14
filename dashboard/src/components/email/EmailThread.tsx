"use client";
import * as React from "react";
import { EmailMessage, type EmailMessageData } from "./EmailMessage";
import { ComposeStrip, type ComposeStripHandle } from "./ComposeStrip";

export type EmailThreadData = {
  id: string;
  subject: string;
  participants: string;
  replyTo?: string[];
  messageCount: number;
  startedAt: string;
  messages: EmailMessageData[];
  composePlaceholder?: string;
};

export type EmailThreadProps = {
  thread: EmailThreadData | null;
  composeRef?: React.Ref<ComposeStripHandle>;
};

function buildThreadContextText(thread: EmailThreadData): string {
  const lines = [`Subject: ${thread.subject}`];
  for (const m of thread.messages) {
    const bodyText = typeof m.body === "string" ? m.body : "";
    lines.push("", `From: ${m.from}`, `Date: ${m.meta}`, "", bodyText);
  }
  return lines.join("\n");
}

export function EmailThread({ thread, composeRef }: EmailThreadProps) {
  const [sendStatus, setSendStatus] = React.useState<string | null>(null);
  const [sending, setSending] = React.useState(false);
  // BUG_AUDIT #017 — synchronous re-entry guard. `sending` state alone
  // doesn't block a double-click + Cmd+Enter combo because React state
  // updates aren't visible until next render; a second invocation lands
  // before the disabled prop reflects the first. The ref flips
  // immediately in the same tick.
  const sendingRef = React.useRef(false);
  // reset send status when the user switches threads.
  // Otherwise a "Sent via Outlook" or failure message from one
  // conversation persists when another is selected.
  React.useEffect(() => {
    setSendStatus(null);
    setSending(false);
    sendingRef.current = false;
  }, [thread?.id]);

  // Track the active thread id so an in-flight send whose response
  // resolves AFTER the user switches threads can be discarded (M11).
  // Without this, the send-status banner from thread A would briefly
  // appear under thread B.
  //
  // M11 followup: in-render ref write (same reasoning as M14 in
  // SessionsClient) closes the same-turn race that the passive-effect
  // version left open.
  const currentThreadIdRef = React.useRef<string | undefined>(thread?.id);
  currentThreadIdRef.current = thread?.id;

  async function sendReply(body: string) {
    if (!thread?.replyTo?.length) {
      setSendStatus("No recipient is available for this local thread.");
      return;
    }
    // BUG_AUDIT #017 — synchronous guard. Without this, a fast double-click
    // OR click + Cmd+Enter both call sendReply before React re-renders the
    // disabled state.
    if (sendingRef.current) return;
    sendingRef.current = true;
    // Capture the thread id at send time so we can compare against the
    // current selection when the network response lands.
    const requestedThreadId = thread.id;
    setSending(true);
    setSendStatus("Sending through Outlook...");
    try {
      const res = await fetch("/api/channels/email/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: thread.replyTo,
          subject: `Re: ${thread.subject}`,
          body,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { messageId?: string; error?: string };
      // Discard the response if the user has navigated to a different
      // thread while the send was in flight.
      if (currentThreadIdRef.current !== requestedThreadId) return;
      if (!res.ok) throw new Error(data.error ?? `status ${res.status}`);
      setSendStatus(`Sent via Outlook · ${data.messageId ?? "message recorded"}`);
    } catch (err) {
      if (currentThreadIdRef.current !== requestedThreadId) return;
      setSendStatus(`Send failed: ${(err as Error).message}`);
    } finally {
      // Always release the re-entry guard so the next click can proceed,
      // regardless of which thread is now active.
      sendingRef.current = false;
      // Only flip sending=false if we're still on the originating thread —
      // when the user switched away, the thread-switch effect already
      // reset `sending` to false, and we don't want a late finally to
      // re-flip a value belonging to a fresh thread context.
      if (currentThreadIdRef.current === requestedThreadId) {
        setSending(false);
      }
    }
  }

  if (!thread) {
    return (
      <div className="p-7 flex flex-col h-full">
        <div className="font-mono text-xs text-ink-mute">
          No local email thread is selected.
        </div>
        <div className="mt-auto">
          <ComposeStrip
            ref={composeRef}
            placeholder="Compose a new Outlook message..."
            aiSuggestion="// local draft composer · no message is sent until you press send"
            disabled
            status="Select a local email audit row to reply through Outlook."
          />
        </div>
      </div>
    );
  }
  return (
    <div className="p-7 flex flex-col h-full overflow-y-auto">
      <div className="mb-3.5">
        <h2 className="text-2xl font-extrabold tracking-tight text-ink leading-tight">
          {thread.subject}
        </h2>
        <div className="flex flex-wrap gap-4.5 font-mono text-[11px] text-ink-soft mt-1">
          <span>{thread.participants}</span>
          <span>{thread.messageCount} messages</span>
          <span>started {thread.startedAt}</span>
        </div>
      </div>
      <div className="flex-1 min-h-0">
        {thread.messages.map((m) => (
          <EmailMessage key={m.id} message={m} />
        ))}
      </div>
      <div className="mt-3">
        <ComposeStrip
          ref={composeRef}
          placeholder={thread.composePlaceholder ?? "Reply…"}
          status={sendStatus ?? undefined}
          disabled={sending || !thread.replyTo?.length}
          enableAiDraft={!!thread.replyTo?.length}
          threadContext={{
            id: thread.id,
            text: buildThreadContextText(thread),
          }}
          onSend={sendReply}
        />
      </div>
    </div>
  );
}
