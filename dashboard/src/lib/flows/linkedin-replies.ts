import type { FlowResult } from "@/lib/flows/_base";
import { pollReplies } from "@/lib/linkedin-bot/replies";

/**
 * Cron flow wrapping the LinkedIn replies sweeper. Runs the same
 * `pollReplies()` that `POST /api/linkedin/replies` runs — single code
 * path for UI clicks and cron ticks.
 */
export async function linkedinRepliesFlow(
  _args: Record<string, unknown> = {},
): Promise<FlowResult> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  try {
    const result = await pollReplies();
    const finishedAt = new Date().toISOString();
    return {
      ok: result.ok,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps: [
        {
          label: "linkedin replies sweep",
          ok: result.ok,
          ms: Date.now() - start,
          detail: `threadsScraped=${result.threadsScraped} newReplies=${result.newReplies} notified=${result.notified} · ${result.note}`,
        },
      ],
      data: result,
      error: result.ok ? undefined : result.note,
    };
  } catch (err) {
    const error = (err as Error).message;
    const finishedAt = new Date().toISOString();
    return {
      ok: false,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps: [
        {
          label: "linkedin replies sweep",
          ok: false,
          ms: Date.now() - start,
          error,
        },
      ],
      error,
    };
  }
}
