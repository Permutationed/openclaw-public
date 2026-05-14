import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import {
  readRules,
  validateRules,
  writeRules,
} from "@/lib/linkedin-bot/auto-withdraw-rules";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// BUG_AUDIT #007: 64KB cap. Rule sets can list multiple match
// patterns + structured config — 64KB is plenty for any realistic
// auto-withdraw config without permitting MB-scale bodies.
const MAX_RULES_BODY = 64 * 1024;

export const GET = withRouteAuth(async () => {
  await ensureBooted();
  const rules = await readRules();
  return NextResponse.json({ rules });
});

export const PUT = withRouteAuth(async (req) => {
  await ensureBooted();
  // Mirror the original "allow empty body, fall through to validate"
  // semantics — only 413 (oversize) is surfaced from the bounded read.
  let body: unknown = {};
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > 0) {
    const parsed = await boundedJsonBody<unknown>(req, MAX_RULES_BODY);
    if (!parsed.ok) {
      if (parsed.status === 413) {
        return NextResponse.json(
          { error: parsed.error },
          { status: parsed.status },
        );
      }
      // For invalid JSON, fall through to the rules validator which
      // will surface a structured 400 — matches the prior swallow.
    } else {
      body = parsed.body;
    }
  }
  const validation = validateRules(body);
  if (!validation.ok) {
    return NextResponse.json(
      { error: "invalid rules", issues: validation.errors },
      { status: 400 },
    );
  }
  try {
    const rules = await writeRules(body);
    return NextResponse.json({ rules });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message },
      { status: 500 },
    );
  }
});
