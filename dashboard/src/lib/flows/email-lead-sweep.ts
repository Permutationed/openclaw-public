import { openLeadsDb } from "@/lib/leads/db";
import { resolveLeadsDbPath } from "@/lib/leads/db-path";
import { seedDefaultMutes } from "@/lib/leads/mute";
import { probeOutlookClassic } from "@/lib/leads/health-probe";
import { readInbox as readInboxRaw } from "@/lib/leads/inbox-reader";
import { classifyMessage } from "@/lib/leads/classifier";
import { enrichDomain } from "@/lib/leads/hunter";
import { notifyLeadViaTelegram } from "@/lib/leads/telegram-notify";
import { runSweep } from "@/lib/leads/sweep";
import { pushPendingDraftsToOutlook } from "@/lib/leads/draft-pusher";
import { matchOutboundRoster } from "@/lib/leads/outbound-roster";
import type { FlowResult, FlowStep } from "@/lib/flows/_base";
import { appendEvent } from "@/server/audit";

export async function emailLeadSweep(_args: Record<string, unknown> = {}): Promise<FlowResult> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  let db: ReturnType<typeof openLeadsDb> | null = null;
  try {
    db = openLeadsDb(resolveLeadsDbPath());
    // First-run seed: default mute patterns. addMute is INSERT OR REPLACE so re-runs are no-ops.
    if (db.listMutes().length === 0) seedDefaultMutes(db);

    const result = await runSweep(db, {
      probe: probeOutlookClassic,
      // {messages, hasMore} return type lets the sweep advance the
      // watermark only when no account hit its cap.
      readInbox: async (since) => {
        return await readInboxRaw({ sinceIso: since, limit: 200, timeoutMs: 90_000 });
      },
      classify: classifyMessage,
      enrich: enrichDomain,
      notifyHighConfidence: notifyLeadViaTelegram,
      matchOutboundRoster: (fromEmail) => matchOutboundRoster(fromEmail),
    });

    // Phase 8 audit: every sweep run emits a single lead.sweep event.
    try {
      appendEvent({
        ts: Date.now(),
        kind: "lead.sweep",
        what: `lead sweep · new=${result.newLeads} muted=${result.muted} classified=${result.classified} notified=${result.notified}`,
        actor: "cron",
        meta: {
          ok: result.ok,
          newLeads: result.newLeads,
          muted: result.muted,
          classified: result.classified,
          notified: result.notified,
          durationMs: result.durationMs,
          error: result.error,
        },
      });
    } catch {
      /* audit must not break the sweep */
    }

    // Push freshly-classified drafts into Outlook's Drafts folder. Always
    // run when the sweep itself succeeded — even if zero new leads landed
    // this tick, a previous tick's failed-push backlog may still be there.
    let pushDetail = "";
    let pushOk = true;
    let pushMs = 0;
    if (result.ok) {
      try {
        const push = await pushPendingDraftsToOutlook(db, { limit: 100 });
        pushMs = push.durationMs;
        pushDetail = `attempted=${push.attempted} pushed=${push.pushed} skipped=${push.skipped} failed=${push.failed}`;
        if (push.failed > 0) {
          // Surface but don't fail the flow — Outlook drafts are best-effort.
          // The pusher already audited per-row failures.
          pushDetail += ` errors=${push.errors.length}`;
        }
        try {
          appendEvent({
            ts: Date.now(),
            kind: "lead.drafts_pushed",
            what: pushDetail,
            actor: "cron",
            meta: {
              attempted: push.attempted,
              pushed: push.pushed,
              skipped: push.skipped,
              failed: push.failed,
              durationMs: push.durationMs,
            },
          });
        } catch {
          /* audit must not break the flow */
        }
      } catch (err) {
        pushOk = false;
        pushDetail = `pusher threw: ${(err as Error).message}`;
        console.warn("[email_lead_sweep] draft pusher threw:", pushDetail);
      }
    }

    const finishedAt = new Date().toISOString();
    const steps: FlowStep[] = [
      { label: "outlook probe", ok: result.ok, ms: 0, detail: result.error },
      {
        label: "sweep",
        ok: result.ok,
        ms: result.durationMs,
        detail: `new=${result.newLeads} muted=${result.muted} classified=${result.classified} notified=${result.notified}`,
      },
    ];
    if (result.ok) {
      steps.push({
        label: "push drafts",
        ok: pushOk,
        ms: pushMs,
        detail: pushDetail,
      });
    }
    // [BUG_AUDIT #119] Include pushOk in the flow's final ok flag.
    // Pre-fix `ok: result.ok` ignored a failed pushPendingDraftsToOutlook
    // entirely — the dashboard reported a successful sweep while drafts
    // sat in the queue undelivered to Outlook. Operators relying on the
    // sweep status had no signal that drafts were stuck.
    const overallOk = result.ok && pushOk;
    return {
      ok: overallOk,
      startedAt,
      finishedAt,
      durationMs: result.durationMs + pushMs,
      steps,
      data: result,
      error: overallOk
        ? result.error
        : result.error ?? (pushOk ? undefined : `push drafts: ${pushDetail}`),
    };
  } catch (err) {
    const finishedAt = new Date().toISOString();
    const error = (err as Error).message;
    console.warn("[email_lead_sweep] unhandled error:", error);
    return {
      ok: false,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps: [{ label: "sweep", ok: false, ms: Date.now() - start, error }],
      error,
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}
