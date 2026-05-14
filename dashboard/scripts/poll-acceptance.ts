#!/usr/bin/env bun
/**
 * Long-running acceptance poller. Periodically scrapes LinkedIn's "sent
 * invitations" page, marks accepted invites in each campaign CSV, and emits
 * a Telegram digest at a configurable local-time anchor each day.
 *
 * Usage:
 *   bun scripts/poll-acceptance.ts [options]
 *
 * Options:
 *   --interval <minutes>   Poll cadence. Default 30.
 *   --digest-at <HH:MM>    Local time to send the daily digest. Default 18:00.
 *   --once                 Poll once and exit (skip the digest).
 *   --no-digest            Run polling forever, never auto-send the digest.
 */

import { pollAcceptance, sendAcceptanceDigest } from "../src/lib/linkedin-bot/acceptance";
import { closeContext } from "../src/lib/linkedin-bot/playwright-driver";

interface Args {
  intervalMinutes: number;
  digestAt: string;
  once: boolean;
  digestEnabled: boolean;
}

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string) => {
    const i = a.indexOf(flag);
    return i < 0 || i === a.length - 1 ? undefined : a[i + 1];
  };
  const has = (flag: string) => a.includes(flag);
  return {
    intervalMinutes: clampInt(Number(get("--interval") ?? 30), 1, 24 * 60),
    digestAt: parseHHMM(get("--digest-at") ?? "18:00"),
    once: has("--once"),
    digestEnabled: !has("--no-digest"),
  };
}

function parseHHMM(s: string): string {
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return "18:00";
  const h = clampInt(Number(m[1]), 0, 23);
  const min = clampInt(Number(m[2]), 0, 59);
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function nextDigestMs(spec: string): number {
  const [hh, mm] = spec.split(":").map(Number);
  const now = new Date();
  const target = new Date(now);
  target.setHours(hh, mm, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.getTime();
}

// Module-level signal flag so an in-flight `pollAcceptance` await wakes the
// loop and exits cleanly at the next safe point. We exit non-zero (130/143)
// so launchd / cron can distinguish a clean stop from "all done".
let stopRequested: NodeJS.Signals | null = null;
function installSignalHandlers(): void {
  const handle = (sig: NodeJS.Signals) => {
    if (stopRequested) return; // double-Ctrl-C: let the OS take over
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
  console.log(
    `[start] interval=${args.intervalMinutes}m digestAt=${args.digestAt} once=${args.once} digest=${args.digestEnabled}`,
  );
  if (args.once) {
    try {
      const r = await pollAcceptance();
      console.log(`[poll] ok=${r.ok} pending=${r.pendingScraped} newAccepted=${r.newlyAccepted} note=${r.note}`);
    } finally {
      await closeContext(true).catch(() => {
        /* one-shot CLI should still exit after reporting the poll result */
      });
    }
    return;
  }

  let nextDigestAt = nextDigestMs(args.digestAt);
  // Anchor the schedule on absolute timestamps. The previous `await poll;
  // await sleep(interval)` cadence drifted by exactly the poll duration on
  // each iteration — slow polls (LinkedIn rate-limited, Playwright stuck)
  // walked the schedule forward indefinitely.
  const intervalMs = args.intervalMinutes * 60_000;
  let nextRunAt = Date.now();
  while (true) {
    if (stopRequested) exitForSignal();
    const r = await pollAcceptance();
    console.log(
      `[poll ${new Date().toISOString()}] ok=${r.ok} pending=${r.pendingScraped} newAccepted=${r.newlyAccepted} note=${r.note}`,
    );
    if (args.digestEnabled && Date.now() >= nextDigestAt) {
      const d = await sendAcceptanceDigest();
      console.log(`[digest] delivered=${d.delivered} count=${d.count} ${d.note ? `note=${d.note}` : ""}`);
      nextDigestAt = nextDigestMs(args.digestAt);
    }
    if (stopRequested) exitForSignal();
    nextRunAt += intervalMs;
    // If a slow poll pushed us past the next slot, skip ahead — sleeping
    // for negative duration would peg the CPU.
    const wait = Math.max(0, nextRunAt - Date.now());
    if (wait === 0) nextRunAt = Date.now() + intervalMs;
    await sleep(wait);
  }
}

run().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
