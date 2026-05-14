export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { listSessions, deleteSession } from "@/lib/chat-sessions";
import { parseFiniteInt } from "@/lib/safe-num";
import { requireRouteAuth } from "@/lib/route-auth";

export async function GET(req: Request) {
  // chat session listing leaked transcripts to unauth'd callers.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const limit = parseFiniteInt(url.searchParams.get("limit"), 50, { min: 1, max: 200 });
  const sessions = await listSessions(limit);
  return Response.json(sessions);
}

export async function DELETE(req: Request) {
  // prevent unauth'd session deletion.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const id = url.searchParams.get("sessionId");
  if (!id) {
    return Response.json({ error: "sessionId required" }, { status: 400 });
  }
  // deleteSession returns false for both ENOENT and EPERM, which conflates
  // "not found" with "couldn't delete". The richer error shape lives in
  // chat-sessions.ts; surface it here.
  const ok = await deleteSession(id);
  return Response.json(
    { ok, error: ok ? undefined : "session missing or could not be deleted" },
    { status: ok ? 200 : 404 },
  );
}
