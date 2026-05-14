export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { readMessages } from "@/lib/chat-sessions";
import { parseFiniteInt } from "@/lib/safe-num";
import { requireRouteAuth } from "@/lib/route-auth";

export async function GET(req: Request) {
  // chat history was readable without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId") ?? url.searchParams.get("session");
  const limit = parseFiniteInt(url.searchParams.get("limit"), 200, { min: 1, max: 1000 });
  if (!sessionId) {
    return Response.json({ error: "sessionId required" }, { status: 400 });
  }
  const messages = await readMessages(sessionId, limit);
  return Response.json({ sessionId, messages });
}
