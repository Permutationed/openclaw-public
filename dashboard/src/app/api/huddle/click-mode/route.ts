import { NextResponse, type NextRequest } from "next/server";
import { ensureBooted } from "@/server/boot";
import { requireRouteAuth } from "@/lib/route-auth";
import {
  readHuddleClickSettings,
  writeHuddleClickSettings,
  type HuddleClickMode,
} from "@/lib/huddle-click-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isHuddleClickMode(value: unknown): value is HuddleClickMode {
  return value === "coordinate-first" || value === "accessibility-first";
}

export async function GET(req: NextRequest) {
  // M4 fix: auth FIRST so an unauthenticated caller cannot trigger
  // ensureBooted() (which spawns watcher/janitor/scheduler subsystems and
  // hydrates secrets). D-97 already gated the disclosure of operator
  // settings; M4 closes the side-effect-before-auth window.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  return NextResponse.json(readHuddleClickSettings());
}

export async function POST(req: NextRequest) {
  // M4 fix: same as GET — auth gate must run before ensureBooted().
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  if (!isHuddleClickMode(body.mode)) {
    return NextResponse.json(
      { error: "mode must be coordinate-first or accessibility-first" },
      { status: 400 },
    );
  }
  return NextResponse.json(writeHuddleClickSettings(body.mode));
}
