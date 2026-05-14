/**
 * Cron flow: every 5 minutes, sweep the inbox and append matched replies
 * to each active campaign's `replies.jsonl`. See `reply-matcher.ts` for
 * the underlying behavior.
 */

import type { FlowResult, FlowStep } from "@/lib/flows/_base";
import { timeStep } from "@/lib/flows/_base";
import {
  runReplyMatcher as realRunReplyMatcher,
  type ReplyMatcherResult,
} from "@/lib/email/reply-matcher";
import { appendEvent } from "@/server/audit";

export interface EmailReplyMatcherFlowDeps {
  runReplyMatcher?: () => Promise<ReplyMatcherResult>;
}

export async function emailReplyMatcherFlow(
  _args: Record<string, unknown> = {},
  deps: EmailReplyMatcherFlowDeps = {},
): Promise<FlowResult<ReplyMatcherResult>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];

  const run = deps.runReplyMatcher ?? (() => realRunReplyMatcher());

  const step = await timeStep<ReplyMatcherResult>(
    steps,
    "reply matcher sweep",
    async () => {
      const r = await run();
      return {
        ok: true,
        detail: `scanned=${r.scanned} matched=${r.matched} campaigns=${r.campaignsTouched.length}`,
        data: r,
      };
    },
  );

  // Audit-event landmark; failure to emit must not break the cron.
  if (step.ok && step.data) {
    try {
      appendEvent({
        ts: Date.now(),
        kind: "email_reply_matcher.swept",
        what: `email reply matcher · scanned=${step.data.scanned} matched=${step.data.matched} campaigns=${step.data.campaignsTouched.length}`,
        actor: "cron",
        meta: {
          scanned: step.data.scanned,
          matched: step.data.matched,
          campaignsTouched: step.data.campaignsTouched,
        },
      });
    } catch {
      /* audit must not break the sweep */
    }
  }

  const finishedAt = new Date().toISOString();
  return {
    ok: step.ok,
    startedAt,
    finishedAt,
    durationMs: Date.now() - start,
    steps,
    data: step.data,
    error: step.error,
  };
}
