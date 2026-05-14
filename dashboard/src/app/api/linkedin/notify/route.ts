import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { notify, readNotifyState, type NotifyKind } from "@/lib/linkedin-bot/notify";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  return NextResponse.json(await readNotifyState());
});

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  let body: {
    action?: string;
    kind?: NotifyKind;
    title?: string;
    bodyText?: string;
    link?: string;
    urgent?: boolean;
  } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    /* allow empty */
  }
  const action = String(body.action ?? "send");
  if (action === "test") {
    const r = await notify({
      kind: "manual",
      title: "Test from /linkedin",
      body: "If you can see this on Telegram, OpenClaw notifications are wired up. 🎉",
      urgent: true,
    });
    return NextResponse.json(r);
  }
  if (action === "send") {
    if (!body.kind || !body.title || !body.bodyText) {
      return NextResponse.json({ error: "kind, title, bodyText required" }, { status: 400 });
    }
    const r = await notify({
      kind: body.kind,
      title: body.title,
      body: body.bodyText,
      link: body.link,
      urgent: body.urgent,
    });
    return NextResponse.json(r);
  }
  return NextResponse.json({ error: "action must be test|send" }, { status: 400 });
});
