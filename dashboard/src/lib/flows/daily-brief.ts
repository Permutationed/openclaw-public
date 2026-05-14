import OpenAI from "openai";
import { env } from "@/lib/env";
import { getAudit } from "@/lib/audit-log";
import { spawnGbrain, parseSearchHits } from "@/lib/gbrain";
import { gh, ensureGhAuth } from "@/lib/gh";
import {
  notify,
  timeStep,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

export interface DailyBriefArgs {
  notify?: FlowNotify;
  hours?: number;
  workspace?: string;
}

export interface DailyBriefData {
  brief: string;
}

const BRIEF_SYS = `You are a fast, terse engineering ops summarizer. Summarize the inputs in 5 lines max:
1. Shipped (last 24h)
2. In-flight (open PRs)
3. Blocked / alerts
4. Knowledge highlight (most-cited recent topic)
5. Suggested next action
No preamble, no markdown. Plain text. Each line under 100 chars.`;

export async function dailyBrief(
  args: DailyBriefArgs,
): Promise<FlowResult<DailyBriefData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const hours = args.hours ?? 24;
  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  const auditLine = await timeStep(steps, "audit summary", async () => {
    try {
      const audit = getAudit();
      const total = audit.countSince(since);
      const byActor = audit.countByActor(since);
      const top = Object.entries(byActor)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
      return {
        ok: true,
        data: `events ${total} (top actors: ${top || "—"})`,
        detail: `total ${total}`,
      };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  const gbLine = await timeStep(steps, "gbrain query last-24h", async () => {
    const r = await spawnGbrain(["query", "yesterday", "--limit", "5"], {
      timeoutMs: 6_000,
    });
    if (r.code !== 0) return { ok: false, error: r.stderr };
    const hits = parseSearchHits(r.stdout);
    return {
      ok: true,
      data: hits.map((h) => `${h.slug}: ${h.snippet.slice(0, 80)}`).join("\n"),
      detail: `${hits.length} hits`,
    };
  });

  // Return prsLine via the step's `data` payload instead of mutating an
  // outer `let` from inside the awaited callback. The mutation pattern
  // happened to work because timeStep awaits its callback, but it's a
  // fragile contract — any future "fire and forget" timing change would
  // silently lose the value.
  const prsStep = await timeStep<string>(steps, "gh pr list", async () => {
    const auth = await ensureGhAuth();
    if (!auth.ok) return { ok: false, error: auth.error };
    const r = await gh(
      [
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "10",
        "--json",
        "number,title,url,isDraft",
      ],
      { cwd: args.workspace ?? process.cwd(), timeoutMs: 30_000 },
    );
    if (r.code !== 0) return { ok: false, error: r.stderr };
    let parsed: { number: number; title: string; url: string; isDraft?: boolean }[] = [];
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      /* skip */
    }
    const text = parsed
      .map((p) => `#${p.number}${p.isDraft ? " (draft)" : ""}: ${p.title}`)
      .join("\n");
    return { ok: true, data: text, detail: `${parsed.length} PRs` };
  });
  const prsLine = (prsStep.data as string | undefined) ?? "";

  const inputs = [
    `=== AUDIT (${hours}h) ===`,
    auditLine.ok ? (auditLine.data as string) : "(audit unavailable)",
    "",
    `=== GBRAIN HIGHLIGHTS ===`,
    gbLine.ok ? (gbLine.data as string) : "(gbrain unavailable)",
    "",
    `=== OPEN PRS ===`,
    prsStep.ok && prsLine ? prsLine : "(no open PRs / gh unavailable)",
  ].join("\n");

  let brief = "";
  await timeStep(steps, "LM summarize", async () => {
    // [D-16] Pre-check LAMBDA_BASE_URL. The OpenAI client treats an empty
    // baseURL as "/", which either throws or sends to localhost; falling
    // back to `brief = inputs` then ships the raw multi-section dump to
    // Telegram (often >4 KB, exceeding limits) without any indication that
    // synthesis was unavailable. Surface a sentinel and skip the LM call.
    if (!env.LAMBDA_BASE_URL || !env.LAMBDA_API_KEY) {
      brief = `(LM unavailable: ${
        !env.LAMBDA_BASE_URL ? "LAMBDA_BASE_URL empty" : "LAMBDA_API_KEY empty"
      }; raw inputs follow)\n\n${inputs}`;
      return { ok: false, error: "lambda not configured" };
    }
    try {
      const client = new OpenAI({
        apiKey: env.LAMBDA_API_KEY,
        baseURL: env.LAMBDA_BASE_URL,
      });
      const c = await client.chat.completions.create({
        model: env.LAMBDA_MODEL,
        messages: [
          { role: "system", content: BRIEF_SYS },
          { role: "user", content: inputs },
        ],
        temperature: 0.3,
        max_tokens: 400,
      });
      brief = c.choices[0]?.message?.content?.trim() ?? "(empty)";
      return { ok: true, detail: brief.slice(0, 80) };
    } catch (e) {
      brief = `(LM error: ${(e as Error).message}; raw inputs follow)\n\n${inputs}`;
      return { ok: false, error: (e as Error).message };
    }
  });

  // [BUG_AUDIT #118] Wrap notify in a timed step and surface its
  // ok-flag in the final result. Pre-fix the notify result was
  // discarded — a failed Telegram send (chat not configured, network
  // blip, channel not implemented for this notify recipient) showed
  // up as ok:true on the daily-brief flow, defeating the entire
  // purpose of the daily brief.
  const notifyStep = await timeStep(steps, "notify", async () => {
    const r = await notify("daily_brief", args.notify, brief);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  });
  return {
    ok: notifyStep.ok,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    steps,
    data: { brief },
    error: notifyStep.ok ? undefined : `notify failed: ${notifyStep.error}`,
  };
}
