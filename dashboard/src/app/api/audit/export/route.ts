export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { requireRouteAuth } from "@/lib/route-auth";
import { listEvents } from "@/server/audit";

export async function GET(req: Request) {
  const auth = requireRouteAuth(req);
  if (!auth.ok) return auth.response;

  // Page through the event store in fixed chunks and use `pull` so each
  // chunk is only produced when the consumer asks for the next one.
  // Previously this loaded up to 100k events into memory and synchronously
  // enqueued them in `start()`, blocking the event loop and ignoring
  // consumer backpressure.
  const PAGE_SIZE = 1_000;
  // D-86: Cap total stream lifetime so a misbehaving (slow / never-reading)
  // client can't pin DB resources indefinitely. 5 min is enough for several
  // GB at typical line bandwidth; abort with a truncation marker after that.
  const STREAM_DEADLINE_MS = 5 * 60_000;
  const startedAt = Date.now();
  let offset = 0;
  let done = false;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (done) return;
      if (Date.now() - startedAt > STREAM_DEADLINE_MS) {
        done = true;
        try {
          controller.enqueue(
            enc.encode(
              JSON.stringify({
                _truncated: true,
                reason: `stream exceeded ${STREAM_DEADLINE_MS}ms`,
                offset,
              }) + "\n",
            ),
          );
        } catch {
          /* controller may already be closed */
        }
        controller.close();
        return;
      }
      const events = listEvents({ limit: PAGE_SIZE, offset });
      if (events.length === 0) {
        done = true;
        controller.close();
        return;
      }
      // Build one buffer per page so we enqueue ~one Uint8Array per pull
      // (cheaper than one per event).
      let chunk = "";
      for (const e of events) chunk += JSON.stringify(e) + "\n";
      controller.enqueue(enc.encode(chunk));
      offset += events.length;
      if (events.length < PAGE_SIZE) {
        done = true;
        controller.close();
      }
    },
    cancel() {
      done = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": 'attachment; filename="audit.jsonl"',
      "Cache-Control": "no-store",
    },
  });
}
