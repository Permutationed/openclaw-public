export type LeadCategory =
  | "investor"
  | "biotech"
  | "yc-peer"
  | "customer-reply"
  | "recruiter"
  | "school"
  | "other-real"
  | "newsletter"
  | "system"
  | "spam";

/**
 * Lead lifecycle states.
 *   - pending:   awaiting human action (drafted, shown in /leads)
 *   - sending:   atomic claim — server is calling Outlook right now.
 *                Used to prevent double-sends from concurrent requests
 *                or replays. The send route claims this state
 *                via `transitionLeadAction(id, "pending", "sending")`.
 *                If Outlook succeeds the row flips to "sent"; if it fails
 *                the row flips back to "pending" with the error captured.
 *   - sent:      Outlook accepted the message.
 *   - discarded: human rejected the lead.
 */
export type LeadAction = "pending" | "sending" | "sent" | "discarded";

export interface LeadRow {
  id: string;
  outlookMessageId: string;
  outlookThreadId: string | null;
  receivedAt: string;
  fromName: string;
  fromEmail: string;
  fromDomain: string;
  toEmails: string[];
  subject: string;
  bodyText: string;
  category: LeadCategory;
  confidence: number;
  rationale: string;
  draftReply: string | null;
  enrichmentJson: string | null;
  action: LeadAction;
  actedAt: string | null;
  sentMessageId: string | null;
  /** Outlook account email this lead was received on. Empty string for legacy rows. */
  targetInbox?: string;
  createdAt: string;
  /** Outlook's local draft id, populated once the draft has been pushed to the Drafts folder. */
  outlookDraftId?: string | null;
  /** ISO timestamp of when the draft was pushed to Outlook. */
  outlookDraftedAt?: string | null;
}

export interface MuteEntry {
  id: number;
  pattern: string;
  patternType: "sender" | "domain" | "regex";
  expiresAt: string | null;
  createdAt: string;
}

export interface CostEntry {
  id: number;
  ts: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  surface: string;
}

export interface InboxMessage {
  outlookMessageId: string;
  outlookThreadId: string | null;
  receivedAt: string;
  fromName: string;
  fromEmail: string;
  toEmails: string[];
  subject: string;
  bodyText: string;
  /** Outlook mail account email this message was read from. */
  targetInbox?: string;
  /** True when the account already sent a later message in this Outlook thread. */
  hasLaterOutbound?: boolean;
}
