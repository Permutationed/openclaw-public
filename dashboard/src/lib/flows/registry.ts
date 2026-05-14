import type { FlowResult, FlowNotify } from "@/lib/flows/_base";
import { shipViaClaude } from "@/lib/flows/ship-via-claude";
import { shipViaCodexUse } from "@/lib/flows/ship-via-codex-use";
import { triagePrComments } from "@/lib/flows/triage-pr-comments";
import { dailyBrief } from "@/lib/flows/daily-brief";
import { bugToFix } from "@/lib/flows/bug-to-fix";
import { screenshotRegression } from "@/lib/flows/screenshot-regression";
import { researchThenBrief } from "@/lib/flows/research-then-brief";
import { sweepToolFailures } from "@/lib/flows/sweep-tool-failures";
import { selfCheck } from "@/lib/flows/self-check";
import { memoryAudit } from "@/lib/flows/memory-audit";
import { emailLeadSweep } from "@/lib/flows/email-lead-sweep";
import { leadsProfileSync } from "@/lib/flows/leads-profile-sync";
import { emailReplyMatcherFlow } from "@/lib/flows/email-reply-matcher";
import { linkedinAcceptanceFlow } from "@/lib/flows/linkedin-acceptance";
import { linkedinRepliesFlow } from "@/lib/flows/linkedin-replies";
import { linkedinAutoWithdrawFlow } from "@/lib/flows/linkedin-auto-withdraw";
import {
  generateAndAppendDrafts,
  pollAndImportLikes,
} from "@/lib/x-likes/flows";
import { runRepliesFlow } from "@/lib/x/replies-flow";
import { reconciliationCycleFlow } from "@/lib/flows/reconciliation-cycle";

export interface FlowEntry {
  name: string;
  description: string;
  /** Default cron expression. null = chat-only (no cron). */
  defaultCron: string | null;
  /** Run handler with a free-form args object, returns a normalized FlowResult. */
  run(args: Record<string, unknown>): Promise<FlowResult>;
}

function asFlowNotify(value: unknown): FlowNotify | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as { channel?: string; recipient?: string };
  if (!v.channel || !v.recipient) return undefined;
  if (
    v.channel !== "telegram" &&
    v.channel !== "email" &&
    v.channel !== "x" &&
    v.channel !== "linkedin"
  ) {
    return undefined;
  }
  return { channel: v.channel, recipient: String(v.recipient) };
}

export const FLOWS: Record<string, FlowEntry> = {
  ship_via_claude_code: {
    name: "ship_via_claude_code",
    description: "Prompt → Claude Code in workspace → PR → review → notify.",
    defaultCron: null,
    run: (args) =>
      shipViaClaude({
        prompt: String(args.prompt ?? ""),
        workspace: args.workspace ? String(args.workspace) : undefined,
        branch: args.branch ? String(args.branch) : undefined,
        base: args.base ? String(args.base) : undefined,
        notify: asFlowNotify(args.notify),
        force: Boolean(args.force),
      }),
  },
  ship_via_codex_use: {
    name: "ship_via_codex_use",
    description: "Prompt → /codex-use runbook → Codex.app puppet → PR → review → notify.",
    defaultCron: null,
    run: (args) =>
      shipViaCodexUse({
        prompt: args.prompt ? String(args.prompt) : undefined,
        workspace: String(args.workspace ?? ""),
        mode: (args.mode as "conservative" | "deep" | undefined) ?? "conservative",
        branch: args.branch ? String(args.branch) : undefined,
        base: args.base ? String(args.base) : undefined,
        notify: asFlowNotify(args.notify),
        codexTimeoutMs:
          typeof args.codexTimeoutMs === "number" ? args.codexTimeoutMs : undefined,
        force: Boolean(args.force),
      }),
  },
  triage_pr_comments: {
    name: "triage_pr_comments",
    description: "Poll open PRs for review comments; rescue with Claude Code per cluster.",
    defaultCron: "*/15 * * * *",
    run: (args) =>
      triagePrComments({
        workspace: args.workspace ? String(args.workspace) : undefined,
        reviewer: args.reviewer ? String(args.reviewer) : undefined,
        notify: asFlowNotify(args.notify),
        reportOnly: Boolean(args.reportOnly),
      }),
  },
  daily_brief: {
    name: "daily_brief",
    description: "Last-24h summary (audit + gbrain + open PRs) sent to a channel.",
    defaultCron: "0 8 * * *",
    run: (args) =>
      dailyBrief({
        notify: asFlowNotify(args.notify),
        hours: typeof args.hours === "number" ? args.hours : undefined,
        workspace: args.workspace ? String(args.workspace) : undefined,
      }),
  },
  bug_to_fix: {
    name: "bug_to_fix",
    description: "Capture event → gbrain dup check → ship_via_claude_code or link to dup.",
    defaultCron: null,
    run: (args) =>
      bugToFix({
        bugText: String(args.bugText ?? args.text ?? ""),
        workspace: args.workspace ? String(args.workspace) : undefined,
        duplicateThreshold:
          typeof args.duplicateThreshold === "number"
            ? args.duplicateThreshold
            : undefined,
        notify: asFlowNotify(args.notify),
      }),
  },
  screenshot_regression: {
    name: "screenshot_regression",
    description: "Hash-diff dashboard pages against baselines; flag regressions.",
    defaultCron: "0 * * * *",
    run: (args) =>
      screenshotRegression({
        pages: Array.isArray(args.pages) ? (args.pages as string[]) : undefined,
        baseUrl: args.baseUrl ? String(args.baseUrl) : undefined,
        notify: asFlowNotify(args.notify),
        install: Boolean(args.install),
      }),
  },
  research_then_brief: {
    name: "research_then_brief",
    description: "Long prompt → research note → gbrain put → optional channel notify.",
    defaultCron: null,
    run: (args) =>
      researchThenBrief({
        query: String(args.query ?? args.prompt ?? ""),
        saveSlug: args.saveSlug ? String(args.saveSlug) : undefined,
        notify: asFlowNotify(args.notify),
      }),
  },
  sweep_tool_failures: {
    name: "sweep_tool_failures",
    description: "Cluster tool_result.ok=false events; optionally rescue top clusters.",
    defaultCron: "0 */6 * * *",
    run: (args) =>
      sweepToolFailures({
        hours: typeof args.hours === "number" ? args.hours : undefined,
        workspace: args.workspace ? String(args.workspace) : undefined,
        notify: asFlowNotify(args.notify),
        minClusterSize:
          typeof args.minClusterSize === "number" ? args.minClusterSize : undefined,
        autoRescue: Boolean(args.autoRescue),
      }),
  },
  self_check: {
    name: "self_check",
    description: "Self-healing regression sweep: list changed files, derive test plan, headless Codex runs them, ship_via_claude_code fixes failures.",
    defaultCron: "0 3 * * *",
    run: (args) =>
      selfCheck({
        workspace: args.workspace ? String(args.workspace) : undefined,
        since: args.since ? String(args.since) : undefined,
        scope: args.scope as "recent-commits" | "full-suite" | string[] | undefined,
        notify: asFlowNotify(args.notify),
        autoFix: args.autoFix === undefined ? true : Boolean(args.autoFix),
        maxFixes: typeof args.maxFixes === "number" ? args.maxFixes : undefined,
        baseUrl: args.baseUrl ? String(args.baseUrl) : undefined,
      }),
  },
  memory_audit: {
    name: "memory_audit",
    description:
      "Snapshot dashboard heap/RSS/system memory; persist to ~/.openclaw/memory-audit/history.jsonl; alert on threshold breach + 1h trend leaks.",
    defaultCron: "*/15 * * * *",
    run: (args) =>
      memoryAudit({
        notify: asFlowNotify(args.notify),
      }),
  },
  email_lead_sweep: {
    name: "email_lead_sweep",
    description: "Read Outlook inbox, classify with Bedrock, surface real leads on /email with drafted replies. Telegram pushes high-confidence leads. NEVER auto-sends.",
    defaultCron: "*/15 * * * *",
    run: (args) => emailLeadSweep(args),
  },
  leads_profile_sync: {
    name: "leads_profile_sync",
    description:
      "Per-person CRM sync. Reads classified leads + Granola transcripts, runs Qwen merge, writes the /leads page surface. Idempotent via per-source watermarks.",
    defaultCron: "*/5 * * * *",
    run: (args) =>
      leadsProfileSync({
        ownEmails: Array.isArray(args.ownEmails)
          ? (args.ownEmails as string[])
          : undefined,
      }),
  },
  email_reply_matcher: {
    name: "email_reply_matcher",
    description: "Sweep inbox for replies to active email campaigns; append matches to <slug>/replies.jsonl.",
    defaultCron: "*/5 * * * *",
    run: (args) => emailReplyMatcherFlow(args),
  },
  linkedin_acceptance: {
    name: "linkedin_acceptance",
    description:
      "Poll LinkedIn 'sent invitations' page; reconcile per-campaign target rows; mark accepted/withdrawn since last sweep.",
    defaultCron: "*/30 * * * *",
    run: (args) => linkedinAcceptanceFlow(args),
  },
  linkedin_replies: {
    name: "linkedin_replies",
    description:
      "Sweep LinkedIn inbox; alert on new inbound DMs from known campaign targets. Idempotent — already-alerted threads are skipped.",
    defaultCron: "0 */2 * * *",
    run: (args) => linkedinRepliesFlow(args),
  },
  linkedin_auto_withdraw: {
    name: "linkedin_auto_withdraw",
    description:
      "Read auto-withdraw rules; for each pending invite older than the threshold, drive Playwright to withdraw and stamp the campaign CSV + state. Caps at 50/cycle.",
    defaultCron: "0 */6 * * *",
    run: (args) => linkedinAutoWithdrawFlow(args),
  },
  x_likes_poll: {
    name: "x_likes_poll",
    description:
      "Scrape Josh's X likes feed via Playwright; auto-import new likes into the VOICE knowledge base.",
    defaultCron: "0 */6 * * *",
    run: (args) =>
      pollAndImportLikes({
        maxScrolls: typeof args.maxScrolls === "number" ? args.maxScrolls : undefined,
        fullScan: Boolean(args.fullScan),
      }),
  },
  x_drafts_generate: {
    name: "x_drafts_generate",
    description:
      "Few-shot Qwen-72B against the VOICE knowledge base to produce N draft tweets; filters and appends to the drafts queue for approval.",
    defaultCron: "0 6 * * *",
    run: (args) =>
      generateAndAppendDrafts({
        force: Boolean(args.force),
        n: typeof args.n === "number" ? args.n : undefined,
        skipIfPendingAtLeast:
          typeof args.skipIfPendingAtLeast === "number"
            ? args.skipIfPendingAtLeast
            : undefined,
      }),
  },
  x_replies_scan: {
    name: "x_replies_scan",
    description:
      "Scrape X mentions, AI-suggest replies grounded in the VOICE KB, append to replies.jsonl for human review.",
    defaultCron: "*/30 * * * *",
    run: async () => {
      const startedAt = new Date().toISOString();
      const start = Date.now();
      const result = await runRepliesFlow();
      const finishedAt = new Date().toISOString();
      return {
        ok: result.ok,
        startedAt,
        finishedAt,
        durationMs: Date.now() - start,
        steps: [
          {
            label: "x replies scan",
            ok: result.ok,
            ms: Date.now() - start,
            detail: result.data
              ? `scanned=${result.data.mentionsScanned} appended=${result.data.suggestionsAppended} muted=${result.data.muted} cursorAdvanced=${result.data.cursorAdvanced}`
              : undefined,
            error: result.error,
          },
        ],
        data: result.data,
        error: result.error,
      };
    },
  },
  reconciliation_cycle: {
    name: "reconciliation_cycle",
    description:
      "Cross-reference Granola transcripts + recent emails against Hyper memory; auto-correct contradicted facts and answer open questions via Qwen-72B.",
    defaultCron: "*/15 * * * *",
    run: () => reconciliationCycleFlow(),
  },
};

export function listFlows(): Array<{
  name: string;
  description: string;
  defaultCron: string | null;
}> {
  return Object.values(FLOWS).map((f) => ({
    name: f.name,
    description: f.description,
    defaultCron: f.defaultCron,
  }));
}
