#!/usr/bin/env bun
/**
 * Long-running reply poller. Periodically sweeps the LinkedIn inbox and pings
 * Telegram in real-time for any new inbound DM whose sender is recognizable
 * as a campaign target.
 *
 * Usage:
 *   bun scripts/poll-replies.ts [options]
 *
 * Options:
 *   --interval <minutes>   Poll cadence. Default 10.
 *   --once                 Poll once and exit.
 */

import { pollReplies } from "../src/lib/linkedin-bot/replies";
import { closeContext } from "../src/lib/linkedin-bot/playwright-driver";

interface Args {
  intervalMinutes: number;
  once: boolean;
}

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string) => {
    const i = a.indexOf(flag);
    return i < 0 || i === a.length - 1 ? undefined : a[i + 1];
  };
  return {
    intervalMinutes: clampInt(Number(get("--interval") ?? 10), 1, 24 * 60),
    once: a.includes("--once"),
  };
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Module-level signal flag: lets an in-flight pollReplies finish, then exits
// non-zero (130/143) so a supervisor can distinguish manual abort from a
// regular completion (`once` + return).
let stopRequested: NodeJS.Signals | null = null;
function installSignalHandlers(): void {
  const handle = (sig: NodeJS.Signals) => {
    if (stopRequested) return;
    stopRequested = sig;
    console.log(`[stop] received ${sig}; exiting after current poll`);
  };
  process.on("SIGINT", () => handle("SIGINT"));
  process.on("SIGTERM", () => handle("SIGTERM"));
}

function exitForSignal(): never {
  const code = stopRequested === "SIGINT" ? 130 : 143;
  process.exit(code);
}

async function run() {
  const args = parseArgs();
  installSignalHandlers();
  console.log(`[start] interval=${args.intervalMinutes}m once=${args.once}`);
  if (args.once) {
    try {
      const r = await pollReplies();
      console.log(
        `[poll] ok=${r.ok} threads=${r.threadsScraped} new=${r.newReplies} alerted=${r.notified} note=${r.note}`,
      );
    } finally {
      await closeContext(true).catch(() => {
        /* one-shot CLI should still exit after reporting the poll result */
      });
    }
    return;
  }
  // Anchor cadence on absolute timestamps so a slow poll doesn't drift the
  // schedule by `pollDuration`.
  const intervalMs = args.intervalMinutes * 60_000;
  let nextRunAt = Date.now();
  while (true) {
    if (stopRequested) exitForSignal();
    const r = await pollReplies();
    console.log(
      `[poll ${new Date().toISOString()}] ok=${r.ok} threads=${r.threadsScraped} new=${r.newReplies} alerted=${r.notified}`,
    );
    if (stopRequested) exitForSignal();
    nextRunAt += intervalMs;
    const wait = Math.max(0, nextRunAt - Date.now());
    if (wait === 0) nextRunAt = Date.now() + intervalMs;
    await sleep(wait);
  }
}

run().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
