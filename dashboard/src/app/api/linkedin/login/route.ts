import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { getLoginStatus, refreshLoginStatus, startLogin, logout } from "@/lib/linkedin-bot/login";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async (req: Request) => {
  await ensureBooted();
  const url = new URL(req.url);
  const refresh = url.searchParams.get("refresh");
  if (refresh === "1") {
    const status = await refreshLoginStatus();
    return NextResponse.json(status);
  }
  return NextResponse.json(getLoginStatus());
});

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  let body: { action?: string } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    /* allow empty */
  }
  const action = String(body.action ?? "start");
  if (action === "start") {
    const status = await startLogin();
    return NextResponse.json(status);
  }
  if (action === "logout") {
    const status = await logout();
    return NextResponse.json(status);
  }
  if (action === "refresh") {
    const status = await refreshLoginStatus();
    return NextResponse.json(status);
  }
  return NextResponse.json({ error: "action must be start|logout|refresh" }, { status: 400 });
});
