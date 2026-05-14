import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { VALID_CHANNELS, readPacer, type ChannelKey } from "@/lib/pacer/settings";
import { writeCampaignTargetsCsv } from "@/lib/pacer/sources/email-campaign";
import { importCsv } from "@/lib/pacer/sources/csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function paramsChannel(
  ctx: { params: Promise<{ channel: string }> },
): Promise<ChannelKey | null> {
  const { channel } = await ctx.params;
  const c = String(channel || "").toLowerCase();
  return (VALID_CHANNELS as string[]).includes(c) ? (c as ChannelKey) : null;
}

/** Cap CSV import body. Anything larger than 10 MiB is rejected before
 * the body is read into memory so a giant payload can't OOM the Node
 * process. */
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export const POST = withRouteAuth(async (req: Request, ctx: { params: Promise<{ channel: string }> }) => {
  // When Content-Length is present, reject early without buffering the body.
  // The post-read csvText.length check below catches missing/wrong headers.
  const clHeader = req.headers.get("content-length");
  if (clHeader) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) {
      return NextResponse.json(
        { error: "invalid Content-Length" },
        { status: 400 },
      );
    }
    if (cl > MAX_IMPORT_BYTES) {
      return NextResponse.json(
        { error: `body too large (${cl} > ${MAX_IMPORT_BYTES})` },
        { status: 413 },
      );
    }
  }
  await ensureBooted();
  const channel = await paramsChannel(ctx);
  if (!channel) return NextResponse.json({ error: "unknown channel" }, { status: 404 });
  const contentType = req.headers.get("content-type") || "";
  let csvText = "";
  let lastImportPath: string | undefined;
  if (contentType.includes("application/json")) {
    // BUG_AUDIT #069: previously the JSON path used `req.json()` with no
    // size guard at all — the early Content-Length check above was the
    // only defense, and a JSON body without CL (or with a lying CL)
    // could still buffer arbitrary memory. Use the bounded reader.
    const { boundedJsonBody } = await import("@/lib/route-helpers");
    const parsed = await boundedJsonBody<{ csv?: unknown; path?: unknown }>(
      req,
      MAX_IMPORT_BYTES,
      (x): x is { csv?: unknown; path?: unknown } =>
        !!x && typeof x === "object" && !Array.isArray(x),
    );
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    csvText = typeof parsed.body.csv === "string" ? parsed.body.csv : "";
    lastImportPath = typeof parsed.body.path === "string" ? parsed.body.path : undefined;
  } else {
    // BUG_AUDIT #009: pre-fix this path did `await req.text()` with no
    // streaming guard — a chunked CSV without (or with a lying)
    // Content-Length drained the full body BEFORE the post-read length
    // check ran. `boundedTextBody` mirrors `boundedJsonBody`'s
    // streaming reader (byte counter + reader.cancel at cap) for the
    // raw-text case, so an oversize chunked CSV is now aborted near the
    // cap instead of buffered into memory.
    const { boundedTextBody } = await import("@/lib/route-helpers");
    const parsedText = await boundedTextBody(req, MAX_IMPORT_BYTES);
    if (!parsedText.ok) {
      return NextResponse.json({ error: parsedText.error }, { status: parsedText.status });
    }
    csvText = parsedText.text;
  }
  if (!csvText.trim()) {
    return NextResponse.json({ error: "csv body required" }, { status: 400 });
  }
  const cfg = readPacer(channel);
  if (channel === "email" && cfg.source.kind === "email-campaign") {
    await writeCampaignTargetsCsv(cfg.source.slug, csvText);
    return NextResponse.json({
      channel,
      mode: "email-campaign",
      slug: cfg.source.slug,
      enqueued: 0,
      skipped: 0,
      totalRows: csvText.split(/\r?\n/).filter((l) => l.trim()).length - 1,
    });
  }
  const result = await importCsv(channel, csvText, { lastImportPath });
  return NextResponse.json({ channel, ...result });
});
