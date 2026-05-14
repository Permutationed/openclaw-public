import { NextResponse } from "next/server";
import { withRouteAuth } from "@/lib/route-auth";
import { runOrigamiAgent } from "@/lib/origami/agent";
import { env, getPerplexityApiKey } from "@/lib/env";

export const runtime = "nodejs";
// SSE runs can take 3-10 minutes for a 300-lead bake-off.
export const maxDuration = 900;

interface StartBody {
  prompt?: string;
  targetCount?: number;
  shardCount?: number;
}

export const POST = withRouteAuth(async (req) => {
  let body: StartBody;
  try {
    body = (await req.json()) as StartBody;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const prompt = body.prompt?.trim();
  if (!prompt) return NextResponse.json({ error: "prompt required" }, { status: 400 });
  if (prompt.length > 4000) return NextResponse.json({ error: "prompt too long" }, { status: 400 });

  const targetCount = clampInt(body.targetCount ?? env.ORIGAMI_DEFAULT_TARGET, 1, 5000);
  const shardCount = clampInt(body.shardCount ?? env.ORIGAMI_DEFAULT_SHARDS, 1, 50);

  const apiKey = getPerplexityApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "PERPLEXITY_API_KEY not configured (env or keychain account 'perplexity-api-key')" },
      { status: 503 },
    );
  }

  const enc = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      heartbeat = setInterval(() => {
        try { controller.enqueue(enc.encode(": keepalive\n\n")); } catch { /* ignore */ }
      }, 10_000);
      try {
        for await (const event of runOrigamiAgent({ prompt, targetCount, shardCount, apiKey, signal: req.signal })) {
          if (req.signal.aborted) break;
          const frame = `data: ${JSON.stringify(event)}\n\n`;
          controller.enqueue(enc.encode(frame));
        }
      } catch (err) {
        // BUG_AUDIT #083: previously the raw exception message was
        // streamed into the SSE frame — operator stack frames /
        // PERPLEXITY_API_KEY-related upstream errors visible to any
        // client. Log internally; surface a stable public code.
        const detail = String((err as Error)?.message ?? err);
        console.warn("[origami/run] stream failed:", detail);
        const publicMsg = "origami run failed";
        const frame = `data: ${JSON.stringify({ type: "error", runId: "(unknown)", code: "internal_error", message: publicMsg })}\n\n`;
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
});

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
