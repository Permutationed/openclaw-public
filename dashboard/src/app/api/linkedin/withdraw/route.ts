import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { withdrawConnect } from "@/lib/linkedin-bot/connect-pw";
import {
  setWithdrawn,
  readAcceptanceState,
  canonicalizeProfileUrl,
} from "@/lib/linkedin-bot/acceptance";
import { isLinkedInProfileUrl } from "@/lib/linkedin-bot/linkedin-selectors";
import { evaluateCooldown } from "@/lib/linkedin-bot/cooldown";
import { appendEvent } from "@/server/audit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #007: 16KB cap. Withdraw bodies carry a slug, profileUrl,
// optional reason, and dryRun — all small fields. Anything bigger is
// abuse; the route used to swallow read errors silently which both
// hid problems and allowed unbounded buffering.
const MAX_WITHDRAW_BODY = 16 * 1024;

interface WithdrawBody {
  slug?: string;
  profileUrl?: string;
  dryRun?: boolean;
  reason?: string;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  // Allow empty/no body for backwards compatibility (the route then
  // 400s on missing slug/profileUrl below). Oversize bodies still
  // reject with 413 from boundedJsonBody's CL preflight.
  let body: WithdrawBody = {};
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > 0) {
    const parsed = await boundedJsonBody<WithdrawBody>(req, MAX_WITHDRAW_BODY);
    if (!parsed.ok) {
      // 413 oversize bodies must surface; 400 invalid JSON falls through
      // to the pre-existing "allow empty body" semantics.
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
  const slug = typeof body.slug === "string" ? body.slug.trim() : "";
  const rawProfileUrl =
    typeof body.profileUrl === "string" ? body.profileUrl.trim() : "";
  if (!slug) {
    return NextResponse.json(
      { error: "slug is required" },
      { status: 400 },
    );
  }
  if (!rawProfileUrl || !isLinkedInProfileUrl(rawProfileUrl)) {
    return NextResponse.json(
      { error: "profileUrl must be a https://www.linkedin.com/in/<vanity> URL" },
      { status: 400 },
    );
  }
  // BUG-A-4 (high): canonicalize at the route boundary so trailing-slash /
  // locale-subdomain / query-string variants collide with the canonical
  // acceptance state keys (and with the watch map keys produced by
  // pollAcceptance). Without this, the accepted-target guard below misses
  // and setWithdrawn writes a no-op for any non-canonical input.
  const profileUrl = canonicalizeProfileUrl(rawProfileUrl);
  const dryRun = !!body.dryRun;
  const reason =
    typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : "manual-withdraw";

  // BUG-A-10 (high): refuse to drive a withdraw during an active LinkedIn
  // cooldown — withdraw clicks count against the same rate-limit budget as
  // connect/inbox/post, and pressing Withdraw on stale invites during a
  // cooldown demonstrably extends the window. Manual cooldowns (operator
  // override) still allow the action so an operator can clean up after
  // setting one themselves.
  const cd = await evaluateCooldown();
  if (cd.active && cd.reason !== "manual") {
    return NextResponse.json(
      {
        ok: false,
        skipped: "cooldown",
        cooldown: { reason: cd.reason, until: cd.until },
        error: `LinkedIn cooldown active (${cd.reason ?? "unknown"}) until ${cd.until ?? "manual clear"} — withdraw blocked to avoid extending it`,
      },
      { status: 409 },
    );
  }

  // BUG-A-20 (medium): refuse to call withdrawConnect when state shows the
  // target is "accepted" — withdrawConnect navigates to the sent-invitations
  // page (which only lists pending invites) and would fall through to
  // {found:false, ok:true}, then setWithdrawn would flip an accepted
  // connection to "withdrawn" in state, contradicting reality. The actual
  // LinkedIn action for an accepted connection is "Remove connection" via
  // a different DOM path; refuse the operation rather than corrupt state.
  const state = await readAcceptanceState();
  const previous = state.perTarget[profileUrl];
  if (previous && previous.lastStatus === "accepted") {
    return NextResponse.json(
      {
        ok: false,
        skipped: "already_accepted",
        error: `target ${profileUrl} is already accepted — use Remove connection (not implemented), not Withdraw`,
      },
      { status: 409 },
    );
  }

  const result = await withdrawConnect({ profileUrl, dryRun });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, found: result.found, dryRun, error: result.error ?? "withdraw failed" },
      { status: 502 },
    );
  }
  if (dryRun) {
    return NextResponse.json({
      ok: true,
      dryRun: true,
      found: result.found,
    });
  }
  // Real withdraw landed (or invite was already gone). Mark state +
  // emit a single audit row so the operator can trace the action.
  const setResult = await setWithdrawn(slug, profileUrl, reason);
  try {
    appendEvent({
      ts: Date.now(),
      kind: "li.invite_withdrawn",
      what: `LinkedIn invite withdrawn · ${profileUrl}`,
      actor: "user",
      meta: {
        slug,
        profileUrl,
        reason,
        found: result.found,
        changed: setResult.changed,
      },
    });
  } catch {
    /* audit must not block the response */
  }
  return NextResponse.json({
    ok: true,
    dryRun: false,
    found: result.found,
    changed: setResult.changed,
  });
});
