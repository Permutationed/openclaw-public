"use client";
import * as React from "react";
import { ChannelPageShell } from "../ChannelPageShell";
import type {
  ChannelStaticInfo,
  InboxAdapter,
  InboxItem,
  InboxThread,
  InboxThreadMessage,
} from "../types";

interface LiThreadDto {
  threadKey: string;
  sender: string;
  preview: string;
  unread: boolean;
  capturedAt: string;
  href?: string;
}

const DM_INFO: ChannelStaticInfo = {
  channel: "linkedin",
  label: "LinkedIn",
  connectionLabel: "linkedin · playwright bot",
  connected: true,
  inboxHeading: "DMs",
  outboundHeading: "DMs",
  // The DMs tab is read-only: outbound campaign UI lives in the Start
  // Campaign tab; auto-withdraw lives in Current Outgoing. Don't surface
  // the legacy queue or auto-send dial here.
  canAutoSend: false,
  hideLegacyQueue: true,
  canReply: false,
  replyHint:
    "DM replies aren't wired through the dashboard yet — open LinkedIn to reply directly.",
};

export function DMsTab() {
  const adapter = React.useMemo<InboxAdapter>(
    () => ({
      async list(): Promise<InboxItem[]> {
        const r = await fetch("/api/channels/linkedin/inbox", {
          cache: "no-store",
        });
        if (!r.ok) return [];
        const j = (await r.json()) as { threads?: LiThreadDto[] };
        return (j.threads ?? []).map((t) => ({
          id: t.threadKey,
          fromLabel: t.sender,
          preview: t.preview,
          receivedAt: t.capturedAt,
          unread: t.unread,
        }));
      },
      async getThread(id): Promise<InboxThread | null> {
        const r = await fetch("/api/channels/linkedin/inbox", {
          cache: "no-store",
        });
        if (!r.ok) return null;
        const j = (await r.json()) as { threads?: LiThreadDto[] };
        const t = (j.threads ?? []).find((x) => x.threadKey === id);
        if (!t) return null;
        const messages: InboxThreadMessage[] = [
          {
            id: `${t.threadKey}-preview`,
            fromLabel: t.sender,
            body: t.preview || "(no preview captured)",
            sentAt: t.capturedAt,
          },
        ];
        return {
          id: t.threadKey,
          subject: undefined,
          participants: t.sender,
          messages,
        };
      },
      async reply() {
        // BUG-A-45 (low): the LinkedIn DM channel doesn't have a wired
        // reply path yet. DM_INFO already sets `canReply: false` so the
        // shell shouldn't even render the reply textarea — but defensively,
        // return a discriminated `{ ok: false, retryable: false }`-ish
        // outcome so a buggy shell that does call reply() shows a clear
        // "not implemented" terminal error rather than a "retry?" prompt.
        return {
          ok: false,
          error:
            "linkedin reply not wired — open LinkedIn directly to respond (this action will not retry)",
        };
      },
      async refresh() {
        // BUG-A-34 (low): inspect the response so a 401/5xx surfaces as an
        // error instead of pretending the sweep succeeded.
        const r = await fetch("/api/channels/linkedin/inbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sweep" }),
        });
        if (!r.ok) {
          throw new Error(
            `linkedin inbox sweep failed: HTTP ${r.status} (sign in at /linkedin if 401)`,
          );
        }
      },
    }),
    [],
  );

  return <ChannelPageShell info={DM_INFO} inbox={adapter} />;
}
