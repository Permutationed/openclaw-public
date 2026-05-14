import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import {
  readSettings,
  SettingsCorruptError,
  writeSettings,
} from "@/lib/x-likes/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  try {
    const settings = await readSettings();
    return NextResponse.json({ ok: true, settings });
  } catch (err) {
    if (err instanceof SettingsCorruptError) {
      // Surface the corruption explicitly so the UI can render a "repair"
      // hint. Do NOT silently fall back to defaults — that's what the
      // prior version did and it caused A5-5 (corrupt file silently
      // re-enabled VOICE).
      return NextResponse.json(
        {
          ok: false,
          error: err.message,
          settingsCorrupt: true,
        },
        { status: 503 },
      );
    }
    throw err;
  }
}

interface SettingsBody {
  enabled?: boolean;
}

/**
 * Toggle VOICE on/off. When OFF:
 *   - x_likes_poll still runs (corpus stays fresh)
 *   - x_drafts_generate is skipped
 *   - Approve / Edit endpoints reject
 *   - Already-queued voice items in the X queue still go (separate kill switch)
 *
 * Writes use the safe-default reader so a torn/corrupt prior file can be
 * overwritten cleanly by the user toggling.
 */
export async function POST(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const body = (await req.json().catch(() => ({}))) as SettingsBody;
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json(
      { ok: false, error: "enabled (boolean) required" },
      { status: 400 },
    );
  }
  const updated = await writeSettings({ enabled: body.enabled });
  return NextResponse.json({ ok: true, settings: updated });
}
