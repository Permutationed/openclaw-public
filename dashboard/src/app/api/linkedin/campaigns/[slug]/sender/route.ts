import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import {
  getStatus,
  stopDrip,
  type SenderStatus,
} from "@/lib/linkedin-bot/runner";
import {
  isProcessAlive,
  readSenderLockPid,
  readSenderStatus,
  writeSenderStatus,
} from "@/lib/linkedin-bot/sender-state";
import { evaluateCooldown } from "@/lib/linkedin-bot/cooldown";
import { readTargets } from "@/lib/campaigns/targets";
import { withRouteAuth } from "@/lib/route-auth";
import { assertSafeSlug } from "@/lib/email/campaigns";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #007: 64KB cap on the inbound body. The body carries
// pace knobs + quietHoursLocal — small in practice, but 64KB leaves
// room for future structured options without risking unbounded
// buffering ahead of Playwright/state-write side effects.
const MAX_SENDER_BODY = 64 * 1024;

/**
 * A#9: reject malformed LinkedIn campaign slugs instead of normalizing
 * them to a different slug. Previously `slugify("sales!!!")` would silently
 * become `"sales"` and start a real LinkedIn send against an unrelated
 * campaign. Mirrors the strict validation pattern used by email campaign
 * routes (`assertSafeSlug` from `lib/email/campaigns`).
 */
async function paramsSlug(
  ctx: { params: Promise<{ slug: string }> },
): Promise<string | null> {
  const { slug } = await ctx.params;
  const raw = String(slug ?? "").trim();
  if (!raw) return null;
  try {
    assertSafeSlug(raw);
  } catch {
    return null;
  }
  return raw;
}

function countPending(status: SenderStatus, pendingRows: number) {
  const normalized = normalizeBurstStatus(status);
  return {
    ...normalized,
    pendingRows,
  };
}

function normalizeBurstStatus(status: SenderStatus): SenderStatus {
  if (
    status.paceMode === "burst" &&
    status.burstTotal > 0 &&
    status.burstWindowMinutes > 0
  ) {
    return {
      ...status,
      perDay: Math.ceil((status.burstTotal * 24 * 60) / status.burstWindowMinutes),
    };
  }
  return status;
}

function fallbackRunningStatus(slug: string, pid: number): SenderStatus {
  // BUG-A-26 (low): the previous synthetic status hardcoded
  // dryRun:false / connectOnly:true regardless of how the actual sender
  // was launched. UI then displayed bogus pace info — operator could
  // think a real run was happening when actually a dry-run was, or
  // assume connect-only when the sender had a personalized note. Set
  // these to the sentinel `null` (UI surface should display "unknown"
  // for null) and surface a clearer lastError so the operator sees the
  // status synthesis is approximate, not authoritative.
  return {
    ...getStatus(slug),
    state: "running",
    // The flags below are unknown when sender.status.json is missing —
    // signal that explicitly rather than fabricating defaults.
    dryRun: null as unknown as boolean,
    connectOnly: null as unknown as boolean,
    lastError: `external sender running as pid ${pid} (status file missing — flags unknown)`,
  };
}

async function readLiveStatus(slug: string): Promise<SenderStatus> {
  const inProcess = getStatus(slug);
  if (inProcess.state !== "idle") return inProcess;

  const [snapshot, lockPid] = await Promise.all([
    readSenderStatus(slug),
    Promise.resolve(readSenderLockPid(slug)),
  ]);
  const livePid = lockPid && isProcessAlive(lockPid) ? lockPid : null;
  if (snapshot) {
    return {
      ...snapshot,
      state: livePid ? snapshot.state : "idle",
      nextTickAt: livePid ? snapshot.nextTickAt : null,
    };
  }
  if (livePid) return fallbackRunningStatus(slug, livePid);
  return inProcess;
}

function intOption(value: unknown, fallback: number, min: number, max?: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  const clampedLow = Math.max(min, rounded);
  return typeof max === "number" ? Math.min(max, clampedLow) : clampedLow;
}

// BUG_AUDIT #012: previously every LinkedIn pacing knob was min-clamped
// only — a caller could request perDay=10000 / burstTotal=10000 and the
// sender would actually attempt that volume, tripping LinkedIn's anti-
// abuse heuristics and getting the operator's account flagged. These
// caps are deliberately conservative: 50 invites/day is well above any
// human sender's real cadence, but well below the platform's hard
// daily wall (~100 invites/day for established accounts before the
// "weekly invite limit" cooldown kicks in).
const LIMITS_LI_SENDER = {
  perDayMax: 50,
  burstTotalMax: 20,
  burstWindowMinutesMax: 24 * 60, // a full day
  jitterMinutesMax: 240, // 4h of jitter is already extreme
} as const;

async function countPendingRows(slug: string): Promise<number> {
  const targets = await readTargets(slug);
  return targets.rows.filter((row) => {
    const status = (row.extra.status ?? "").trim().toLowerCase();
    return row.profile_url.trim() && !status;
  }).length;
}

export const GET = withRouteAuth(async (_req, ctx: { params: Promise<{ slug: string }> }) => {
  await ensureBooted();
  const slug = await paramsSlug(ctx);
  if (!slug) return NextResponse.json({ error: "invalid slug" }, { status: 400 });
  const pendingRows = await countPendingRows(slug);
  return NextResponse.json({ sender: countPending(await readLiveStatus(slug), pendingRows) });
});

export const POST = withRouteAuth(async (req, ctx: { params: Promise<{ slug: string }> }) => {
  await ensureBooted();
  const slug = await paramsSlug(ctx);
  if (!slug) return NextResponse.json({ error: "invalid slug" }, { status: 400 });

  // Allow empty body (the route falls through to a stop/start
  // default in that case). Oversize bodies still reject 413.
  let body: {
    action?: string;
    confirmed?: boolean;
    perDay?: unknown;
    jitterMinutes?: unknown;
    quietHoursLocal?: unknown;
    burstTotal?: unknown;
    burstWindowMinutes?: unknown;
  } = {};
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > 0) {
    const parsed = await boundedJsonBody<typeof body>(req, MAX_SENDER_BODY);
    if (!parsed.ok) {
      if (parsed.status === 413) {
        return NextResponse.json(
          { error: parsed.error },
          { status: parsed.status },
        );
      }
    } else {
      body = parsed.body;
    }
  }
  const action = String(body.action ?? "start");
  const pendingRows = await countPendingRows(slug);

  if (action === "stop" || action === "pause") {
    const inProcess = getStatus(slug);
    if (inProcess.state !== "idle") {
      return NextResponse.json({ ok: true, sender: countPending(stopDrip(slug), pendingRows) });
    }
    const { stopDetachedSender } = await import("@/lib/linkedin-bot/sender-process");
    stopDetachedSender(slug);
    return NextResponse.json({
      ok: true,
      sender: countPending({
        ...(await readLiveStatus(slug)),
        state: "stopping",
      }, pendingRows),
    });
  }

  if (action !== "start" && action !== "resume") {
    return NextResponse.json({ error: "action must be start|resume|pause|stop" }, { status: 400 });
  }
  if (body.confirmed !== true) {
    return NextResponse.json(
      { error: "confirmed:true required because this sends real LinkedIn connection requests" },
      { status: 400 },
    );
  }

  if (pendingRows === 0) {
    return NextResponse.json({ error: "no pending LinkedIn targets" }, { status: 409 });
  }

  const cd = await evaluateCooldown();
  if (cd.active) {
    const sender = {
      ...(await readLiveStatus(slug)),
      cooldownUntil: cd.until,
      cooldownReason: cd.reason,
      lastError:
        cd.reason === "weekly_invite_limit"
          ? "LinkedIn limit has been reached"
          : `LinkedIn cooldown active: ${cd.reason ?? "unknown"}`,
    };
    return NextResponse.json(
      {
        ok: false,
        error:
          cd.reason === "weekly_invite_limit"
            ? `LinkedIn limit has been reached${cd.until ? ` until ${cd.until}` : ""}`
            : `LinkedIn cooldown active (${cd.reason ?? "unknown"})${cd.until ? ` until ${cd.until}` : ""}`,
        sender: countPending(sender, pendingRows),
      },
      { status: 409 },
    );
  }

  const jitterMinutes = intOption(body.jitterMinutes, 20, 0, LIMITS_LI_SENDER.jitterMinutesMax);
  const burstTotal = intOption(body.burstTotal, 4, 1, LIMITS_LI_SENDER.burstTotalMax);
  const burstWindowMinutes = intOption(
    body.burstWindowMinutes,
    30,
    1,
    LIMITS_LI_SENDER.burstWindowMinutesMax,
  );
  const equivalentPerDay = Math.ceil((burstTotal * 24 * 60) / burstWindowMinutes);
  const perDay = body.perDay === undefined
    ? Math.min(LIMITS_LI_SENDER.perDayMax, equivalentPerDay)
    : intOption(body.perDay, equivalentPerDay, 1, LIMITS_LI_SENDER.perDayMax);
  const quietHoursLocal =
    typeof body.quietHoursLocal === "string" && body.quietHoursLocal.trim()
      ? body.quietHoursLocal.trim()
      : "22-7";

  const current = await readLiveStatus(slug);
  if (current.state !== "idle") {
    return NextResponse.json({ ok: true, sender: countPending(current, pendingRows) });
  }

  const startedAt = new Date().toISOString();
  const { startDetachedSender } = await import("@/lib/linkedin-bot/sender-process");
  const detached = await startDetachedSender(slug, {
    dryRun: false,
    connectOnly: true,
    perDay,
    jitterMinutes,
    quietHoursLocal,
    burstTotal,
    burstWindowMinutes,
  });
  // BUG-A-43 (critical): the parent claims a pending-spawn lock before
  // calling spawn(). When a sibling POST is mid-spawn, the second call
  // returns ok:false here — surface that as 409 instead of fabricating
  // a SenderStatus the client will display as "running".
  if (!detached.ok) {
    const reason =
      detached.reason === "pending_spawn"
        ? `another sender start is already in progress${detached.heldByPid ? ` (parent pid=${detached.heldByPid})` : ""}`
        : `sender lock held by pid ${detached.heldByPid ?? "?"}`;
    return NextResponse.json(
      {
        ok: false,
        error: reason,
        sender: countPending(
          { ...(await readLiveStatus(slug)), lastError: reason },
          pendingRows,
        ),
      },
      { status: 409 },
    );
  }
  const sender: SenderStatus = {
    slug,
    state: "running",
    perDay,
    jitterMinutes,
    quietHoursLocal,
    dryRun: false,
    connectOnly: true,
    paceMode: "burst",
    burstTotal,
    burstWindowMinutes,
    startedAt,
    lastTickAt: null,
    nextTickAt: null,
    sentInRun: 0,
    errorsInRun: 0,
    lastError: `detached sender pid ${detached.pid}`,
    lastResult: null,
    cooldownUntil: null,
    cooldownReason: null,
  };
  await writeSenderStatus(slug, {
    ...sender,
    pid: detached.pid,
    updatedAt: startedAt,
  });
  return NextResponse.json({ ok: true, sender: countPending(sender, pendingRows) });
});
