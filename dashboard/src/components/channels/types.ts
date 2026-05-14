import type { ReactNode } from "react";

export type ChannelKey = "email" | "linkedin" | "x";

export interface InboxItemMeta {
  categoryPill?: { label: string; tone?: "ok" | "warn" | "default" };
  confidencePct?: number;
  targetInbox?: string;
}

export interface InboxItem {
  id: string;
  /** Person/handle/email this thread is with. */
  fromLabel: string;
  /** Subject line or first-line preview. */
  subject?: string;
  /** Short preview of latest message. */
  preview: string;
  /** Wallclock for sort/display. ISO string. */
  receivedAt: string;
  /** True when not yet replied / unread. */
  unread?: boolean;
  /** Optional channel-specific badges/labels (used by /email for category, confidence, target inbox). */
  meta?: InboxItemMeta;
}

export interface InboxThreadMessage {
  id: string;
  fromLabel: string;
  body: string;
  sentAt: string;
  outbound?: boolean;
}

export interface InboxThread {
  id: string;
  subject?: string;
  participants: string;
  messages: InboxThreadMessage[];
}

export interface InboxAdapter {
  list(tab?: string): Promise<InboxItem[]>;
  getThread(id: string): Promise<InboxThread | null>;
  reply(threadId: string, body: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional secondary action surfaced as a button next to "Send reply" (e.g. "Mute sender"). */
  rowAction?(threadId: string, action: string): Promise<{ ok: boolean; error?: string }>;
  /** Trigger a fresh sweep/poll of inbound. */
  refresh?(): Promise<void>;
}

export interface PacerView {
  enabled: boolean;
  burstTotal: number;
  burstWindowMinutes: number;
  source: PacerSourceView;
  quietHoursLocal?: string;
}

export type PacerSourceView =
  | { kind: "csv"; lastImportPath?: string }
  | { kind: "leads"; minConfidence: number; categories?: string[] }
  | { kind: "ai-prompt"; prompt: string; refresh: "manual" | "daily"; lastRefreshAt?: string }
  | {
      kind: "email-campaign";
      slug: string;
      template: string;
      lastResearchAt?: string;
      lastStoppedReason?: "completed" | "cooldown" | "cap_reached" | "error_budget";
    };

export interface QueueView {
  id: string;
  recipient: string;
  subject?: string;
  body: string;
  status: "queued" | "sent" | "error";
  createdAt: string;
  sentAt?: string;
  errorMessage?: string;
}

export interface WorkerView {
  running: boolean;
  nextSendInMs?: number;
  totalSent: number;
  totalErrors: number;
  reason?: string;
  lastSendAt?: string;
}

export interface ChannelTab {
  key: string;
  label: string;
}

export interface ChannelStaticInfo {
  channel: ChannelKey;
  label: string;
  /** Connection display: e.g. "outlook · owner@astraea.example". */
  connectionLabel: string;
  connected: boolean;
  /** Inbox column heading. */
  inboxHeading: string;
  /** Outbound column heading. */
  outboundHeading: string;
  /** Inline help text under heading. */
  helper?: ReactNode;
  /**
   * When false, hide the reply textarea — the channel exposes incoming threads
   * for review but doesn't have a wired reply path yet. User responds in the
   * destination app.
   */
  canReply?: boolean;
  /** Banner shown above the reply box explaining where replies go. */
  replyHint?: string;
  /**
   * When false, hide the auto-send dial entirely (pacer config + start/stop).
   * Used for channels where auto-outbound would be unsafe (e.g. X has no DM
   * path; calling sendX would broadcast a public tweet).
   */
  canAutoSend?: boolean;
  /** Explanation shown in the outbound column when canAutoSend is false. */
  autoSendDisabledReason?: string;
  /** Optional inbox tabs (e.g. pending/sent/discarded). When set, shell calls inbox.list(activeTab). */
  tabs?: ChannelTab[];
  /** Optional secondary action label, shown next to "Send reply" in the thread view. */
  rowActionLabel?: string;
  /** Optional content rendered below the two-pane shell (e.g. MuteListPanel). */
  belowShell?: ReactNode;
  /** Optional channel-specific panel shown inside the outbound column. */
  outboundPanel?: ReactNode;
  /** Hide the legacy queue/sent lists when a channel owns its own outbound surface. */
  hideLegacyQueue?: boolean;
}
