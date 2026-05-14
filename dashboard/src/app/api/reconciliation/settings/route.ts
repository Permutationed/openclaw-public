import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { readSettings, writeSettings } from "@/lib/reconciliation/settings";
import type { ReconciliationSettings } from "@/lib/reconciliation/settings";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #008: 64KB cap. Reconciliation settings is a small
// flat object of numeric knobs; 64KB leaves plenty of room for
// future structured options.
const MAX_RECON_SETTINGS_BODY = 64 * 1024;

function validateSettings(
  partial: Partial<ReconciliationSettings>,
): string | null {
  const { cycleIntervalMinutes, maxAutoCorrectsPerCycle, maxAutoCorrectsPerDay, autoCorrectConfidenceThreshold, emailDigestMinConfidence } = partial;

  if (cycleIntervalMinutes !== undefined) {
    if (!Number.isInteger(cycleIntervalMinutes) || cycleIntervalMinutes < 1 || cycleIntervalMinutes > 1440) {
      return "cycleIntervalMinutes must be an integer 1..1440";
    }
  }
  if (maxAutoCorrectsPerCycle !== undefined) {
    if (!Number.isInteger(maxAutoCorrectsPerCycle) || maxAutoCorrectsPerCycle < 0 || maxAutoCorrectsPerCycle > 100) {
      return "maxAutoCorrectsPerCycle must be an integer 0..100";
    }
  }
  if (maxAutoCorrectsPerDay !== undefined) {
    if (!Number.isInteger(maxAutoCorrectsPerDay) || maxAutoCorrectsPerDay < 0 || maxAutoCorrectsPerDay > 1000) {
      return "maxAutoCorrectsPerDay must be an integer 0..1000";
    }
  }
  if (autoCorrectConfidenceThreshold !== undefined) {
    if (typeof autoCorrectConfidenceThreshold !== "number" || autoCorrectConfidenceThreshold < 0 || autoCorrectConfidenceThreshold > 1) {
      return "autoCorrectConfidenceThreshold must be a float 0..1";
    }
  }
  if (emailDigestMinConfidence !== undefined) {
    if (typeof emailDigestMinConfidence !== "number" || emailDigestMinConfidence < 0 || emailDigestMinConfidence > 1) {
      return "emailDigestMinConfidence must be a float 0..1";
    }
  }
  return null;
}

export const GET = withRouteAuth(async () => {
  const settings = await readSettings();
  return NextResponse.json(settings);
});

export const POST = withRouteAuth(async (req) => {
  const parsed = await boundedJsonBody<unknown>(req, MAX_RECON_SETTINGS_BODY);
  if (!parsed.ok) {
    return NextResponse.json(
      { ok: false, error: parsed.error },
      { status: parsed.status },
    );
  }
  const body = parsed.body;

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: "body must be a settings object" }, { status: 400 });
  }

  const partial = body as Partial<ReconciliationSettings>;
  const validationError = validateSettings(partial);
  if (validationError) {
    return NextResponse.json({ ok: false, error: validationError }, { status: 400 });
  }

  await writeSettings(partial);
  const settings = await readSettings();
  return NextResponse.json({ ok: true, settings });
});
