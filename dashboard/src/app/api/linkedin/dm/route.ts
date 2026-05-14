import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { sendLinkedInDm, validateDmInput } from "@/lib/linkedin-bot/dm";
import { appendEvent } from "@/server/audit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #007: 16KB cap. LinkedIn DM bodies are capped at 8000
// chars by the platform; 16KB leaves headroom and stops a bad
// caller from buffering MB-scale payloads before validateDmInput
// runs — which matters because the next step drives Playwright.
const MAX_DM_BODY = 16 * 1024;

interface Body {
  profileUrl?: unknown;
  text?: unknown;
}

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();

  const parsed = await boundedJsonBody<Body>(req, MAX_DM_BODY);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  const profileUrl = typeof body.profileUrl === "string" ? body.profileUrl : "";
  const text = typeof body.text === "string" ? body.text : "";
  if (!profileUrl || !text) {
    return NextResponse.json(
      { error: "profileUrl and text required" },
      { status: 400 },
    );
  }

  // Validate at the route boundary so client errors return 400 instead of
  // being mistaken for a Playwright send failure (502).
  const validation = validateDmInput({ profileUrl, text });
  if (!validation.ok) {
    return NextResponse.json(
      { ok: false, error: validation.reason ?? "invalid input" },
      { status: 400 },
    );
  }

  const result = await sendLinkedInDm({ profileUrl, text });
  // BUG_AUDIT #013: audit append must be best-effort. The DM has
  // already been sent (or attempted) by the time we reach this
  // point — a failed audit JSONL write must not turn a successful
  // side effect into a 500 the operator interprets as "send failed
  // — retry", which would re-DM the same profile.
  try {
    appendEvent({
      ts: Date.now(),
      kind: "li.dm",
      what: result.ok
        ? `linkedin DM sent to ${profileUrl}`
        : `linkedin DM failed: ${result.error ?? "?"}`,
      actor: "user",
      meta: {
        targetProfile: profileUrl,
        textLength: text.length,
        ok: result.ok,
        error: result.error,
      },
    });
  } catch (auditErr) {
    console.warn(
      "[linkedin/dm] audit append failed:",
      (auditErr as Error).message,
    );
  }

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error ?? "send failed" },
      { status: 502 },
    );
  }
  return NextResponse.json({
    ok: true,
    sentAt: result.sentAt,
  });
});
