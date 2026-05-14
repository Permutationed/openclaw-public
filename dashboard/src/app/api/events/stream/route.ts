/**
 * /api/events/stream — Server-Sent Events feed for the global Ticker.
 *
 * On connect: emits the latest 12 audit events (newest first reversed so the
 * client sees them in chronological order). Then subscribes to the in-process
 * audit pub/sub and forwards each new appendEvent until the client
 * disconnects.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { listEvents, subscribe } from "@/server/audit";
import { requireRouteAuth } from "@/lib/route-auth";

export async function GET(req: Request) {
  const auth = requireRouteAuth(req);
  if (!auth.ok) return auth.response;

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      function safeEnqueue(chunk: Uint8Array) {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          closed = true;
        }
      }

      // SSE preamble — comment line keeps proxies from buffering.
      safeEnqueue(enc.encode(`: connected\n\n`));

      // Replay the last 12 events.
      const recent = listEvents({ limit: 12 }).reverse();
      for (const e of recent) {
        safeEnqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      }

      // Heartbeat every 25s so middleware proxies don't kill the conn.
      const heartbeat = setInterval(() => {
        safeEnqueue(enc.encode(`: hb\n\n`));
      }, 25_000);

      const unsub = subscribe((e) => {
        safeEnqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      });

      const onAbort = () => {
        closed = true;
        clearInterval(heartbeat);
        unsub();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      req.signal.addEventListener("abort", onAbort);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
