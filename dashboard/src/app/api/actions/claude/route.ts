import { NextResponse } from "next/server";
import { runClaude, runClaudeOnce } from "@/lib/claude-spawn";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { ALLOWED_CWD_DESCRIPTION, isAllowedCwd } from "@/lib/cwd-policy";
import { boundedJsonBody, respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";

// BUG_AUDIT #006: 64KB cap on the inbound body. Claude prompts are
// human-authored — even a long instruction block is well under 64KB;
// anything larger is either a misbehaving caller or an attempt to
// OOM the dashboard before the subprocess gets spawned.
const MAX_CLAUDE_BODY = 64 * 1024;

export const POST = withRouteAuth(async (req) => {
  try {
    await ensureBooted();
  } catch (err) {
    // BUG_AUDIT #048: stop leaking raw exception text (absolute paths,
    // vendor stack frames, env hints). respondError logs the detail.
    return respondError(500, "boot failed", err);
  }
  const parsed = await boundedJsonBody<{
    prompt?: string;
    cwd?: string;
    stream?: boolean;
    dryRun?: boolean;
  }>(req, MAX_CLAUDE_BODY);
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
  const cwd = body?.cwd;
  if (body?.dryRun) {
    return NextResponse.json({
      ok: true,
      dryRun: true,
      command: "claude",
      prompt,
      cwd: cwd ?? null,
      stream: Boolean(body.stream),
    });
  }
  if (cwd && !isAllowedCwd(cwd)) {
    return NextResponse.json(
      { error: `cwd not in allow-list (${ALLOWED_CWD_DESCRIPTION})` },
      { status: 400 },
    );
  }

  if (body?.stream) {
    const enc = new TextEncoder();
    // previously had no heartbeat or cancel handler. Idle
    // periods broke the SSE connection and a closed client kept the
    // Claude run alive. Wire heartbeat + a cancel that the run loop
    // can read via the request signal.
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        heartbeat = setInterval(() => {
          try { controller.enqueue(enc.encode(": keepalive\n\n")); } catch { /* ignore */ }
        }, 15_000);
        try {
          // pass req.signal so the SUBPROCESS itself
          // is killed on client disconnect, not just the async-iter loop.
          for await (const chunk of runClaude(prompt, { cwd, signal: req.signal })) {
            if (req.signal.aborted) break;
            const frame = `data: ${JSON.stringify(chunk)}\n\n`;
            controller.enqueue(enc.encode(frame));
          }
        } catch (err) {
          const frame = `data: ${JSON.stringify({
            type: "stderr",
            data: String((err as Error)?.message ?? err),
          })}\n\n`;
          try { controller.enqueue(enc.encode(frame)); } catch { /* swallow */ }
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          try { controller.close(); } catch { /* swallow */ }
        }
      },
      cancel() {
        if (heartbeat) clearInterval(heartbeat);
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  try {
    const result = await runClaudeOnce(prompt, { cwd });
    return NextResponse.json(result);
  } catch (err) {
    // BUG_AUDIT #048: redact internal error detail from the wire.
    return respondError(500, "claude run failed", err);
  }
});
