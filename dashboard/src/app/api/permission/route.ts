import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth, withRouteAuth } from "@/lib/route-auth";
import {
  getStatus,
  setMode,
  setAllowlist,
  runProbe,
  type PermissionMode,
} from "@/lib/permission-watcher";
import { listEvents } from "@/server/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_MODES = new Set<PermissionMode>(["off", "ask", "auto"]);

const PERM_KIND_PREFIX = "perm.";

function recentEvents(limit = 20) {
  return listEvents({ limit: 100 })
    .filter((e) => e.kind.startsWith(PERM_KIND_PREFIX))
    .slice(0, limit);
}

export async function GET(req: Request) {
  // permission allowlist + automation-access posture exposed.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const status = getStatus();
  return NextResponse.json({
    mode: status.state.mode,
    effectiveMode: status.effectiveMode,
    automationAccess: status.state.automationAccess,
    allowlist: status.state.allowlist,
    anomalyBrake: status.state.anomalyBrake,
    watching: status.watching,
    recentEvents: recentEvents(),
  });
}

interface PutBody {
  mode?: unknown;
  allowlist?: unknown;
  action?: unknown;
}

export const PUT = withRouteAuth(async (req) => {
  await ensureBooted();
  let body: PutBody;
  try {
    body = (await req.json()) as PutBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (typeof body.mode === "string") {
    if (!VALID_MODES.has(body.mode as PermissionMode)) {
      return NextResponse.json({ error: "mode must be off|ask|auto" }, { status: 400 });
    }
    setMode(body.mode as PermissionMode);
  }
  if (Array.isArray(body.allowlist)) {
    // D-100: Validate bundle-id syntax. macOS bundle IDs are reverse-DNS
    // strings of letters/digits/dots/hyphens. Reject anything else so the
    // allowlist isn't silently poisoned with garbage that auto-allow logic
    // can never match.
    const BUNDLE_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
    const candidates = body.allowlist.filter(
      (s): s is string => typeof s === "string" && s.length > 0 && s.length <= 256,
    );
    const invalid = candidates.filter((s) => !BUNDLE_ID_RE.test(s));
    if (invalid.length > 0) {
      return NextResponse.json(
        {
          error: `allowlist contains invalid bundle IDs: ${invalid.slice(0, 5).join(", ")}${invalid.length > 5 ? "…" : ""}`,
        },
        { status: 400 },
      );
    }
    setAllowlist(candidates);
  }
  if (body.action === "test-automation-access") {
    const probe = await runProbe();
    return NextResponse.json({ ok: true, probe, ...getStatus() });
  }
  return NextResponse.json({ ok: true, ...getStatus() });
});
