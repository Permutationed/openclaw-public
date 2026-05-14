import { NextResponse } from "next/server";
import {
  existsSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  createReadStream,
} from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { env } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { loadMode, isPaused } from "@/lib/x/mode";
import { isPostizConfigured } from "@/lib/channels/x";
import { isXBrowserConfigured } from "@/lib/channels/x-browser";
import { requireRouteAuth } from "@/lib/route-auth";
import type { XQueueItem } from "@/lib/x/gate";
import { reconcileXQueue } from "@/lib/x/state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function channelDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x");
}

// BUG_AUDIT #072: previously this slurped the entire queue/sent JSONL
// into memory on every poll — a long-running install with thousands of
// records made the status route the most expensive route in the
// dashboard. Tail-read at most this many bytes; the UI surface only
// renders queueDepth/sentCount summary + a 3-row recent slice anyway.
const MAX_TAIL_BYTES = 512 * 1024;

function loadList(file: string): XQueueItem[] {
  if (!existsSync(file)) return [];
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return [];
  }
  let raw = "";
  try {
    if (stat.size <= MAX_TAIL_BYTES) {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(stat.size);
        readSync(fd, buf, 0, stat.size, 0);
        raw = buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(MAX_TAIL_BYTES);
        readSync(fd, buf, 0, MAX_TAIL_BYTES, stat.size - MAX_TAIL_BYTES);
        raw = buf.toString("utf8");
        // Drop the (likely partial) first line.
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  // Per-line parse so a single torn JSONL line doesn't drop the whole queue/sent count.
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as XQueueItem;
      } catch {
        return null;
      }
    })
    .filter((x): x is XQueueItem => x !== null);
}

// BUG_AUDIT #013: `loadList` only reads the tail 512KB, which is fine
// for the displayed slice but produced wrong totals when the file
// grew past the cap (operators saw their queue/sent counts "drop"
// when older rows scrolled off the tail). `countLines` streams the
// whole file and counts non-empty lines — cheap because it's
// newline-counting only, no JSON.parse. Returns 0 if the file is
// missing or unreadable; status is best-effort, so a transient I/O
// blip should NOT 500 the whole route.
async function countLines(file: string): Promise<number> {
  try {
    const stream = createReadStream(file, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let n = 0;
    for await (const line of rl) {
      if (line.trim()) n += 1;
    }
    return n;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    return 0; // best-effort — don't 500 status if the file is missing/corrupt
  }
}

/**
 * Test-only export. The functional GET handler depends on env.HOME +
 * ensureBooted + reconcileXQueue, all of which need elaborate mocking
 * to drive end-to-end. The line counter is the single load-bearing
 * piece of #013, so we expose it directly for unit tests.
 */
export const __countLinesForTest = countLines;

export async function GET(req: Request) {
  // Status response includes full queue + sent contents and sender mode —
  // local processes should not be able to scrape these without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const dir = channelDir();
  const queueFile = join(dir, "queue.jsonl");
  const sentFile = join(dir, "sent.jsonl");
  const rawQueue = loadList(queueFile);
  const sent = loadList(sentFile);
  // Stream the full files for accurate totals (BUG_AUDIT #013). These
  // run concurrently with the mode/paused/postiz/browser probes so
  // they don't add measurable latency to the status route.
  const [
    mode,
    paused,
    postizReady,
    browserReady,
    queueLineTotal,
    sentLineTotal,
  ] = await Promise.all([
    loadMode(),
    isPaused(),
    isPostizConfigured(),
    isXBrowserConfigured(),
    countLines(queueFile),
    countLines(sentFile),
  ]);
  const { queue, failed, superseded } = reconcileXQueue(rawQueue, sent);
  // Note: we do NOT call checkLoggedInX() here — that opens a Chromium
  // window (~2s) and this status route is hit frequently. Callers that need
  // fresh login status should hit /api/channels/x/login-status explicitly.
  const totalCounts = { queue: queueLineTotal, sent: sentLineTotal };
  const tailWindowCounts = { queue: queue.length, sent: sent.length };
  return NextResponse.json({
    mode,
    paused,
    activeSender: mode.activeSender,
    postizConfigured: postizReady,
    browserConfigured: browserReady,
    // BUG_AUDIT #013: deprecated aliases. Plan D consumers depend on
    // these field names; they now point at the FULL totals (which is
    // what callers wanted all along — they were reading from a
    // truncated tail slice). May be removed once consumers migrate to
    // `totalCounts`.
    queueDepth: totalCounts.queue,
    sentCount: totalCounts.sent,
    totalCounts,
    tailWindowCounts,
    queue,
    sent,
    failedQueueCount: failed.length,
    supersededQueueCount: superseded.length,
    recentSent: sent.slice(-3).reverse(),
    queueErrors: failed,
  });
}
