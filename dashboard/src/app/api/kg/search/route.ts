import { NextResponse, type NextRequest } from "next/server";
import { getKG } from "@/lib/mem0";
import { ensureBooted } from "@/server/boot";
import { spawnGbrain, parseSearchHits } from "@/lib/gbrain";
import { requireRouteAuth } from "@/lib/route-auth";
import { respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function exactProbeTerm(q: string): string | null {
  const terms = q.toLowerCase().match(/[a-z0-9_/-]+/g) ?? [];
  return terms.find((term) => term.includes("_") || term.length >= 16) ?? null;
}

function matchesProbe(values: Array<unknown>, probe: string): boolean {
  const haystack = values
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .toLowerCase();
  return haystack.includes(probe);
}

export async function GET(req: NextRequest) {
  // KG search exposed local memory + drove gbrain subprocesses
  // for unauth'd callers. Require token.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const url = new URL(req.url);
  const q = url.searchParams.get("q");
  if (!q || !q.trim()) {
    return NextResponse.json(
      { error: "missing query parameter `q`" },
      { status: 400 },
    );
  }
  // Hard cap query length to defeat DoS via massive LIKE patterns. The
  // backend (audit-log.search) also caps internally but rejecting at the
  // edge avoids spawning a gbrain subprocess for the query.
  if (q.length > 256) {
    return NextResponse.json(
      { error: "q too long (max 256 chars)" },
      { status: 400 },
    );
  }
  const limitRaw = url.searchParams.get("limit");
  const parsed = limitRaw ? Number(limitRaw) : NaN;
  const limit = Number.isFinite(parsed)
    ? Math.max(1, Math.min(200, Math.floor(parsed)))
    : 20;
  const backend = url.searchParams.get("backend") ?? "mem0";

  if (backend === "gbrain") {
    const r = await spawnGbrain(["query", q, "--limit", String(limit)], {
      timeoutMs: 6_000,
    });
    if (r.code !== 0 && !r.stdout) {
      return NextResponse.json(
        { error: r.stderr || `gbrain query exited ${r.code}`, hits: [] },
        { status: 502 },
      );
    }
    const probe = exactProbeTerm(q);
    const hits = parseSearchHits(r.stdout).filter((hit) =>
      probe ? matchesProbe([hit.slug, hit.snippet], probe) : true,
    );
    return NextResponse.json({ backend, hits });
  }

  try {
    const probe = exactProbeTerm(q);
    const results = (await getKG().search(q, limit)).filter((result) =>
      probe ? matchesProbe([result.id, result.text], probe) : true,
    ).map((result) => {
      const metadata = result.metadata ?? {};
      const slug =
        typeof metadata.slug === "string" && metadata.slug.trim()
          ? metadata.slug
          : result.id;
      return {
        ...result,
        slug,
        snippet: result.text,
      };
    });
    return NextResponse.json({ backend: "mem0", results });
  } catch (err) {
    // BUG_AUDIT #048: redact internal mem0 error detail (the
    // exception text can carry absolute paths, vendor stack frames,
    // and config hints). The UI consumer treats `results` as optional
    // when status is non-2xx (see EntityDrawer.tsx).
    return respondError(500, "kg search failed", err);
  }
}
