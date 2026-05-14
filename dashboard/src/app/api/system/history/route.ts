export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { promises as fsp, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseFiniteInt } from "@/lib/safe-num";
import { requireRouteAuth } from "@/lib/route-auth";

const HISTORY_FILE = join(homedir(), ".openclaw", "memory-audit", "history.jsonl");
/** BUG-A3-18: tail-read this many bytes max instead of slurping the
 * whole file. ~512KB is enough for a few thousand average lines. */
const MAX_TAIL_BYTES = 512 * 1024;

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const limit = parseFiniteInt(url.searchParams.get("limit"), 200, { min: 1, max: 5000 });
  if (!existsSync(HISTORY_FILE)) {
    return Response.json([]);
  }
  try {
    // previously slurped the entire history.jsonl into
    // memory before slicing. Long-running installs accumulate a large
    // file, so even `?limit=1` allocated and parsed the whole thing.
    // Tail-read up to MAX_TAIL_BYTES, drop the (likely partial) first
    // line, then parse and return the last `limit` lines.
    const stat = await fsp.stat(HISTORY_FILE);
    let raw: string;
    if (stat.size <= MAX_TAIL_BYTES) {
      raw = await fsp.readFile(HISTORY_FILE, "utf8");
    } else {
      const fh = await fsp.open(HISTORY_FILE, "r");
      try {
        const buf = Buffer.alloc(MAX_TAIL_BYTES);
        await fh.read(buf, 0, MAX_TAIL_BYTES, stat.size - MAX_TAIL_BYTES);
        raw = buf.toString("utf8");
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        await fh.close();
      }
    }
    const lines = raw.trim().split("\n").filter(Boolean);
    const tail = lines.slice(-limit);
    const samples: unknown[] = [];
    for (const ln of tail) {
      try {
        samples.push(JSON.parse(ln));
      } catch {
        /* skip */
      }
    }
    return Response.json(samples);
  } catch (err) {
    // BUG_AUDIT #058: previously returned raw err.message which could
    // include the absolute history.jsonl path / OS-specific detail.
    // Log details server-side, return a generic public payload.
    console.warn("[system/history] read failed:", (err as Error).message);
    return Response.json({ samples: [], error: "history read failed" }, { status: 500 });
  }
}
