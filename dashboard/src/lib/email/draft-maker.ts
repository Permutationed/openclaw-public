/**
 * DraftMaker — composes the AI email draft pipeline used by the new email
 * page's "Draft with AI" surface.
 *
 * Responsibilities:
 *   1. If `threadId` is provided, load the matching Outlook thread via the
 *      AppleScript inbox reader to give Bedrock the prior message text.
 *   2. If HYPER_API_KEY is set, call Hyper's MCP `ask` tool to pull
 *      grounding context about the recipient / topic. Fail soft: any
 *      error is swallowed and the draft proceeds without Hyper grounding.
 *   3. If the user's prompt mentions scheduling-related keywords, query
 *      Google Calendar for free slots in the next 7 days. A
 *      `CalendarNotConnectedError` becomes a citation hint, not a hard
 *      failure.
 *   4. Build a richer prompt that prepends thread + Hyper + slot context
 *      and hand off to `draftEmailReply` (which carries the daily-cost
 *      gate for the leads classifier + drafts).
 *   5. Return a structured `DraftResponse` — `body` from Bedrock, `to`/
 *      `subject`/`fromAccount` synthesised from the request and thread.
 *
 * All external deps (Bedrock invoke, Hyper, calendar, inbox) are
 * injected via `MakeDraftDeps` so tests can run hermetically.
 */

import {
  DailyCapExceededError,
  draftEmailReply,
  type BedrockInvoke,
} from "./ai-draft";
import {
  CalendarNotConnectedError,
  findFreeSlots as realFindFreeSlots,
  type Slot,
} from "./calendar";
import { askHyper as realAskHyper } from "./hyper-client";
import { readInbox as realReadInbox } from "@/lib/leads/inbox-reader";
import type { InboxMessage } from "@/lib/leads/types";
import type { LeadsDb } from "@/lib/leads/db";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DraftRequest {
  prompt: string;
  fromAccount?: string;
  /** When set, makeDraft loads the thread to ground the reply. */
  threadId?: string;
  recipientEmail?: string;
  recipientName?: string;
}

export interface DraftCitation {
  source: "hyper" | "calendar" | "thread";
  /** Stable key for grouping (e.g. "ask", "free-slots", "not-connected"). */
  refKey: string;
  /** Short human-readable snippet (≤ ~200 chars). */
  snippet: string;
}

export interface DraftWarning {
  /** Stable kind for the UI to localize / branch on. */
  kind:
    | "thread-not-found"
    | "thread-load-failed"
    | "llm-unavailable";
  message: string;
}

export class DraftAlreadyHandledError extends Error {
  constructor(message = "thread already has a later outbound reply") {
    super(message);
    this.name = "DraftAlreadyHandledError";
  }
}

export interface DraftResponse {
  to: string;
  subject: string;
  body: string;
  fromAccount: string;
  citations: DraftCitation[];
  /**
   * B-10: non-fatal degradations that the caller should surface to the
   * user (e.g. "we drafted without thread context because the thread
   * was older than the inbox window"). Empty/undefined when the
   * pipeline completed cleanly.
   */
  warnings?: DraftWarning[];
}

export interface MakeDraftDeps {
  db: LeadsDb;
  invoke?: BedrockInvoke;
  askHyper?: (q: string) => Promise<string>;
  findFreeSlots?: typeof realFindFreeSlots;
  readInbox?: typeof realReadInbox;
}

// ---------------------------------------------------------------------------
// Helpers (exported for unit tests where useful)
// ---------------------------------------------------------------------------

const SCHEDULE_KEYWORDS = /\b(?:schedule|scheduling|time|times|meet|meeting|calendar|availability|avail)\b/i;

export function mentionsScheduling(prompt: string): boolean {
  return SCHEDULE_KEYWORDS.test(prompt);
}

export function truncateSnippet(s: string, max = 200): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max) + "…";
}

export function buildHyperQuestion(req: DraftRequest): string {
  const subject = req.recipientName ?? req.recipientEmail ?? "this contact";
  return `What context do I have about ${subject}, their company, or the topic of this email? User is drafting a reply about: "${req.prompt.slice(0, 500)}"`;
}

/**
 * Subject line for the outgoing draft.
 *  - With a thread: re-use the most recent subject (with `Re: ` prefix
 *    unless the thread already has one).
 *  - Without a thread: take the first non-empty line of the prompt
 *    (truncated to ~80 chars). Never empty.
 */
export function deriveSubject(prompt: string, thread?: ThreadContext): string {
  if (thread?.subject) {
    return /^re:\s/i.test(thread.subject)
      ? thread.subject
      : `Re: ${thread.subject}`;
  }
  const firstLine =
    prompt
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "Draft";
  return firstLine.length > 80 ? firstLine.slice(0, 80) : firstLine;
}

interface ThreadContext {
  /** Plain-text rendering for the system prompt. */
  text: string;
  subject: string | null;
  /** Email address of the most recent inbound sender (used as default `to`). */
  fromEmail: string | null;
  /** Inbox the thread was received at (used as default `fromAccount`). */
  targetInbox: string | null;
  /** True when Outlook shows a later outbound reply after the latest inbound message. */
  hasLaterOutbound: boolean;
}

function summariseThread(messages: InboxMessage[], threadId: string): ThreadContext {
  const seed = messages.find(
    (m) => m.outlookThreadId === threadId || m.outlookMessageId === threadId,
  );
  const resolvedThreadId = seed?.outlookThreadId ?? threadId;
  const matching = messages.filter(
    (m) =>
      (resolvedThreadId && m.outlookThreadId === resolvedThreadId) ||
      m.outlookMessageId === threadId,
  );
  const ordered = matching.sort((a, b) =>
    a.receivedAt < b.receivedAt ? -1 : 1,
  );
  const lines: string[] = [];
  for (const m of ordered) {
    const who = m.fromName ? `${m.fromName} <${m.fromEmail}>` : m.fromEmail;
    lines.push(`From: ${who}`);
    lines.push(`Date: ${m.receivedAt}`);
    lines.push(`Subject: ${m.subject}`);
    lines.push("");
    lines.push(m.bodyText);
    lines.push("---");
  }
  const last = ordered[ordered.length - 1] ?? null;
  return {
    text: lines.join("\n").trim(),
    subject: last?.subject ?? null,
    fromEmail: last?.fromEmail ?? null,
    targetInbox: last?.targetInbox ?? null,
    hasLaterOutbound: last?.hasLaterOutbound === true,
  };
}

function formatSlotList(slots: Slot[]): string {
  return slots
    .slice(0, 8)
    .map((s) => `- ${s.startISO} → ${s.endISO}`)
    .join("\n");
}

function composeThreadText(parts: {
  thread: ThreadContext | null;
  hyper: string | null;
  slots: Slot[];
  prompt: string;
}): string {
  const sections: string[] = [];
  sections.push(`USER REQUEST:\n${parts.prompt.trim()}`);
  if (parts.hyper) {
    sections.push(`HYPER CONTEXT (ground truth):\n${parts.hyper.trim()}`);
  }
  if (parts.slots.length) {
    sections.push(`AVAILABLE FREE SLOTS (next 7 days):\n${formatSlotList(parts.slots)}`);
  }
  if (parts.thread) {
    sections.push(`PRIOR THREAD:\n${parts.thread.text}`);
  } else {
    sections.push(`(No prior thread — this is a fresh outbound message.)`);
  }
  return sections.join("\n\n");
}

function isTransientDraftModelError(err: unknown): boolean {
  const message = (err as Error)?.message ?? String(err);
  return /(?:timed?\s*out|timeout|fetch failed|network|econnreset|econnrefused|eai_again|socket|lambda|upstream)/i.test(message);
}

function deterministicDraftBody(req: DraftRequest, slots: Slot[]): string {
  const greeting = req.recipientName ? `Hi ${req.recipientName},` : "Hi,";
  const prompt = truncateSnippet(req.prompt, 180);
  const slotText = slots.length
    ? `\n\nI can also make ${slots[0].startISO} work if that helps.`
    : "";
  return [
    greeting,
    "",
    `Thanks for the note. ${prompt}`,
    slotText.trim(),
    "",
    "Best,",
  ].filter((line) => line !== undefined).join("\n");
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function makeDraft(
  req: DraftRequest,
  deps: MakeDraftDeps,
): Promise<DraftResponse> {
  if (typeof req.prompt !== "string" || !req.prompt.trim()) {
    throw new Error("prompt is required and must be non-empty");
  }

  const invoke = deps.invoke;
  const askHyperImpl = deps.askHyper ?? realAskHyper;
  const findFreeSlotsImpl = deps.findFreeSlots ?? realFindFreeSlots;
  const readInboxImpl = deps.readInbox ?? realReadInbox;

  const citations: DraftCitation[] = [];
  const warnings: DraftWarning[] = [];

  // --- 1. Thread context (if threadId) ----------------------------------
  let thread: ThreadContext | null = null;
  if (req.threadId) {
    try {
      // Pull a generous window of recent messages and filter by threadId.
      // The AppleScript reader doesn't support querying by thread directly.
      const messages = await readInboxImpl({ limit: 100 });
      thread = summariseThread(messages, req.threadId);
      if (!thread.text) {
        // B-10: threadId was provided but no matching messages turned
        // up — likely the thread is older than the 100-message inbox
        // window or has been archived. Surface this as both a console
        // warning AND a structured warning + citation in the response,
        // so the UI can show "drafted without thread grounding"
        // instead of silently shipping a context-free reply.
        console.warn(
          `[draft-maker] threadId=${req.threadId} not found in last 100 inbox messages; drafting without thread context`,
        );
        warnings.push({
          kind: "thread-not-found",
          message: `Thread ${req.threadId} was not in the last 100 inbox messages — drafting without prior-message grounding.`,
        });
        citations.push({
          source: "thread",
          refKey: "not-found",
          snippet:
            "Requested thread was not in the recent inbox window; reply was drafted without thread context.",
        });
        thread = null;
      } else if (thread.hasLaterOutbound) {
        throw new DraftAlreadyHandledError(
          `Thread ${req.threadId} already has a later outbound reply; skipping draft generation.`,
        );
      }
    } catch (err) {
      if (err instanceof DraftAlreadyHandledError) throw err;
      // B-10: thread-load failure (osascript timeout, malformed JSON,
      // etc.) is non-fatal but must be visible in the response so the
      // caller knows the draft is context-free.
      console.warn(
        "[draft-maker] failed to load thread:",
        (err as Error).message,
      );
      warnings.push({
        kind: "thread-load-failed",
        message: `Failed to load thread ${req.threadId}: ${(err as Error).message}`,
      });
      citations.push({
        source: "thread",
        refKey: "load-failed",
        snippet:
          "Failed to load the requested thread; reply was drafted without thread context.",
      });
      thread = null;
    }
  }

  // --- 2. Hyper grounding (only if API key present) ---------------------
  let hyperText: string | null = null;
  if (process.env.HYPER_API_KEY) {
    try {
      const question = buildHyperQuestion(req);
      const answer = await askHyperImpl(question);
      if (answer && answer.trim()) {
        hyperText = answer;
        citations.push({
          source: "hyper",
          refKey: "ask",
          snippet: truncateSnippet(answer),
        });
      }
    } catch (err) {
      // Fail soft — log and continue with no Hyper grounding.
      console.warn(
        "[draft-maker] hyper grounding failed:",
        (err as Error).message,
      );
    }
  }

  // --- 3. Calendar slots (only if prompt mentions scheduling) -----------
  let slots: Slot[] = [];
  if (mentionsScheduling(req.prompt)) {
    // Window: starts now (no same-day skip — caller can phrase the prompt
    // to mean "next week" if they want; we let Claude filter from the list).
    // Ends 7 days out.
    const now = Date.now();
    const startISO = new Date(now).toISOString();
    const endISO = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
    const tz = process.env.TZ ?? "America/Los_Angeles";
    try {
      slots = await findFreeSlotsImpl({
        durationMin: 30,
        window: { startISO, endISO },
        tz,
      });
      if (slots.length) {
        citations.push({
          source: "calendar",
          refKey: "free-slots",
          snippet: truncateSnippet(formatSlotList(slots)),
        });
      } else {
        citations.push({
          source: "calendar",
          refKey: "no-free-slots",
          snippet: "No free 30-min slots in the next 7 days.",
        });
      }
    } catch (err) {
      if (err instanceof CalendarNotConnectedError) {
        citations.push({
          source: "calendar",
          refKey: "not-connected",
          snippet:
            "Run `bun scripts/google-oauth.ts` to enable scheduling.",
        });
      } else {
        console.warn(
          "[draft-maker] calendar lookup failed:",
          (err as Error).message,
        );
      }
      slots = [];
    }
  }

  // --- 4. Compose & invoke Bedrock --------------------------------------
  const composed = composeThreadText({
    thread,
    hyper: hyperText,
    slots,
    prompt: req.prompt,
  });

  let body: string;
  try {
    const reply = await draftEmailReply(
      {
        thread: { text: composed, id: req.threadId },
        instructions: req.prompt,
      },
      { db: deps.db, invoke },
    );
    body = reply.body;
  } catch (err) {
    if (err instanceof DailyCapExceededError || !isTransientDraftModelError(err)) {
      throw err;
    }
    console.warn(
      "[draft-maker] draft model unavailable; returning deterministic fallback:",
      (err as Error).message,
    );
    warnings.push({
      kind: "llm-unavailable",
      message:
        "The draft model was unavailable, so OpenClaw returned a conservative local fallback draft.",
    });
    body = deterministicDraftBody(req, slots);
  }

  // --- 5. Synthesise the response shape ---------------------------------
  const subject = deriveSubject(req.prompt, thread ?? undefined);
  const to = req.recipientEmail ?? thread?.fromEmail ?? "";
  const fromAccount = req.fromAccount ?? thread?.targetInbox ?? "";

  return {
    to,
    subject,
    body,
    fromAccount,
    citations,
    warnings: warnings.length ? warnings : undefined,
  };
}
