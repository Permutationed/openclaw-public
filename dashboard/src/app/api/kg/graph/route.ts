import { NextResponse, type NextRequest } from "next/server";
import { getKG } from "@/lib/mem0";
import { ensureBooted } from "@/server/boot";
import type { Actor } from "@/lib/types";
import { requireRouteAuth } from "@/lib/route-auth";
import { respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_ACTORS: ReadonlySet<Actor> = new Set<Actor>([
  "user",
  "agent",
  "claude-code",
  "codex",
  "cron",
  "system",
]);

export async function GET(req: NextRequest) {
  // KG graph data exposed without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const url = new URL(req.url);
  const sinceRaw = url.searchParams.get("since");
  const actorRaw = url.searchParams.get("actor");
  const limitRaw = url.searchParams.get("limit");

  const since =
    sinceRaw && !Number.isNaN(Date.parse(sinceRaw))
      ? sinceRaw
      : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const actor: Actor | undefined =
    actorRaw && VALID_ACTORS.has(actorRaw as Actor)
      ? (actorRaw as Actor)
      : undefined;

  const parsed = limitRaw ? Number(limitRaw) : NaN;
  const limit = Number.isFinite(parsed)
    ? Math.max(1, Math.min(2000, Math.floor(parsed)))
    : 200;

  try {
    const graph = await getKG().graph({ since, actor, limit });
    return NextResponse.json(graph);
  } catch (err) {
    // BUG_AUDIT #048: redact internal mem0 error detail. Previously
    // the body included the raw exception message, which can carry
    // absolute paths and vendor stack frames.
    return respondError(500, "kg graph failed", err);
  }
}
