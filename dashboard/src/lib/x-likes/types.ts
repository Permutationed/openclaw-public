/**
 * Shared types for the X likes → voice clone pipeline.
 *
 * Three JSONL stores under ~/.openclaw/dashboard/x-likes/:
 *   - likes.jsonl  — raw scraped feed (immutable, append-only)
 *   - kb.jsonl     — curated training corpus (status flips with Exclude/Re-include)
 *   - drafts.jsonl — model output queue (state machine: pending → approved → sent / rejected)
 */

export interface RawLike {
  /** X tweetId (numeric string) */
  tweetId: string;
  text: string;
  authorHandle: string;
  authorName: string;
  /** Number of attached images/videos. We don't capture media itself. */
  mediaCount: number;
  /** Best-effort timestamp from the tweet card (relative or absolute). */
  likedAt: string;
  /** When the scraper saw it. */
  scrapedAt: string;
}

export type KbSource = "like" | "manual";
export type KbStatus = "included" | "excluded";

export interface KbEntry {
  /** ULID assigned at insert time. Stable across status flips. */
  id: string;
  tweetId: string;
  text: string;
  authorHandle: string;
  source: KbSource;
  status: KbStatus;
  addedAt: string;
  excludedAt?: string;
  reincludedAt?: string;
}

export type DraftStatus =
  | "pending"            // model produced, awaiting user action
  | "approved"           // user tapped POST or EDIT, handed off to X queue
  | "pending_approval"   // gate is awaiting Telegram approval decision
  | "sent"               // X gate confirmed posted
  | "rejected"           // user tapped ✕
  | "error";             // X gate returned an error after approval

export interface Draft {
  /** ULID */
  id: string;
  /** Original model output. Never mutated. */
  text: string;
  status: DraftStatus;
  createdAt: string;
  approvedAt?: string;
  /** If user edited before approving, the edited text actually sent. */
  editedText?: string;
  rejectedAt?: string;
  /** XQueueItem.id once handed off (for cross-reference with x queue/sent.jsonl) */
  xQueueId?: string;
  sentAt?: string;
  postedTweetId?: string;
  postedUrl?: string;
  /** If posting failed at the X gate. */
  errorMessage?: string;
}

/**
 * Persisted toggle for the whole VOICE pipeline. When false:
 *   - x-likes-poll still runs (corpus stays fresh)
 *   - x-drafts-generate skipped
 *   - POST / EDIT buttons grey out in the UI
 *   - Already-queued drafts in the X queue still post (separate kill switch)
 */
export interface VoiceSettings {
  enabled: boolean;
  /** Last time settings were touched. */
  updatedAt: string;
}
