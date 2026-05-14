import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import {
  VALID_CHANNELS,
  patchPacer,
  readPacer,
  writePacer,
  type ChannelKey,
} from "@/lib/pacer/settings";
import { startWorker, getWorkerStatus } from "@/lib/pacer/worker";
import { withFileLock } from "@/lib/file-lock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> },
): Promise<ChannelKey | null> {
  const { channel } = await ctx.params;
  const c = String(channel || "").toLowerCase();
  return (VALID_CHANNELS as string[]).includes(c) ? (c as ChannelKey) : null;
}

// BUG_AUDIT #071: previously the "enable + start; on failure restore"
// sequence was unsynchronized. A concurrent settings PATCH between
// enable and rollback could be clobbered by writePacer(previous). Hold
// a per-channel in-process mutex around the whole read-modify-(maybe-
// rollback) sequence so the rollback path always sees its own pre-state.
const startLockKey = (channel: ChannelKey) => `worker-start:${channel}`;

export const POST = withRouteAuth(async (_req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  return await withFileLock(startLockKey(channel), async () => {
    // Enable before starting. runLoop reads pacer config on its first tick;
    // if we start first it can see `enabled:false` and immediately stop with
    // "pacer disabled", which makes the button look like it did nothing.
    const previous = readPacer(channel);
    await patchPacer(channel, { enabled: true });
    const status = startWorker(channel);
    if (!status.running) {
      // Re-read AFTER startWorker fails so we don't blow away a concurrent
      // PATCH that arrived in between. Only restore the `enabled` flag —
      // other fields a concurrent caller mutated should be preserved.
      const current = readPacer(channel);
      await writePacer(channel, { ...current, enabled: previous.enabled });
      return NextResponse.json(
        {
          ok: false,
          channel,
          worker: status,
          error: status.reason ?? "worker did not start; pacer config left unchanged",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true, channel, worker: status });
  });
});

// Side-effecting POST is the actual start path; this GET only reports
// status, kept for back-compat with pollers. Both sit behind withRouteAuth
// because the side-effecting GET shape is itself questionable (out of scope
// for this fix beyond closing the no-auth hole).
export const GET = withRouteAuth(async (_req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  return NextResponse.json({ channel, worker: getWorkerStatus(channel) });
});
