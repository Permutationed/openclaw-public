import type { FlowResult } from "@/lib/flows/_base";
import { pollAcceptance } from "@/lib/linkedin-bot/acceptance";

/**
 * Cron flow wrapping the LinkedIn acceptance poller. Runs the same
 * `pollAcceptance()` that `POST /api/linkedin/acceptance action:"poll"`
 * runs — keeping a single code path so a UI click and a cron tick produce
 * identical state mutations.
 */
export async function linkedinAcceptanceFlow(
  _args: Record<string, unknown> = {},
): Promise<FlowResult> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  try {
    const result = await pollAcceptance();
    const finishedAt = new Date().toISOString();
    return {
      ok: result.ok,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      steps: [
        {
          label: "linkedin acceptance poll",
          ok: result.ok,
          ms: Date.now() - start,
          detail: `pendingScraped=${result.pendingScraped} newlyAccepted=${result.newlyAccepted} newlyWithdrawn=${result.newlyWithdrawn} · ${result.note}`,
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
          label: "linkedin acceptance poll",
          ok: false,
          ms: Date.now() - start,
          error,
        },
      ],
      error,
    };
  }
}
