import { NextResponse } from "next/server";
import { puppetCodex } from "@/lib/codex-puppet";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody, respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";

// BUG_AUDIT #006: 64KB cap on the inbound body. Codex prompts are
// human-authored — even a long instruction block is well under 64KB;
// anything larger is either a misbehaving caller or an OOM attempt
// before the codex subprocess gets puppeted.
const MAX_CODEX_BODY = 64 * 1024;

export const POST = withRouteAuth(async (req) => {
  try {
    await ensureBooted();
  } catch (err) {
    // BUG_AUDIT #048: redact internal boot error detail from the wire.
    return respondError(500, "boot failed", err);
  }
  const parsed = await boundedJsonBody<{ prompt?: string; dryRun?: boolean }>(
    req,
    MAX_CODEX_BODY,
  );
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  const prompt = body?.prompt;
  if (!prompt || typeof prompt !== "string") {
    return NextResponse.json(
      { error: "prompt required" },
      { status: 400 },
    );
  }
  if (body?.dryRun) {
    return NextResponse.json({
      ok: true,
      dryRun: true,
      command: "codex",
      prompt,
    });
  }
  try {
    const result = await puppetCodex(prompt);
    return NextResponse.json(result);
  } catch (err) {
    // BUG_AUDIT #048: redact internal error detail (Playwright/codex
    // error strings can contain absolute paths and stack frames).
    return respondError(500, "codex run failed", err);
  }
});
