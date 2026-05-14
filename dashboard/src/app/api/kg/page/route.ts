import { NextResponse, type NextRequest } from "next/server";
import { ensureBooted } from "@/server/boot";
import { spawnGbrain, parseGetPage } from "@/lib/gbrain";
import { requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // KG page reads exposed without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const slug = new URL(req.url).searchParams.get("slug");
  if (!slug || !slug.trim()) {
    return NextResponse.json(
      { error: "missing query parameter `slug`" },
      { status: 400 },
    );
  }
  // Cap slug length so a malicious caller can't push a 1MB string into
  // execFile argv → spawn cost / process arg-list overflow.
  if (slug.length > 256) {
    return NextResponse.json(
      { error: "slug too long (max 256 chars)" },
      { status: 400 },
    );
  }
  if (!/^[A-Za-z0-9_/.\-]+$/.test(slug)) {
    return NextResponse.json(
      { error: "slug contains illegal characters" },
      { status: 400 },
    );
  }
  // Reject parent-traversal segments. The current gbrain CLI treats slug as
  // opaque, but the regex above admits `..` and `./.` segments — close that
  // door explicitly so a future CLI change that touches the filesystem with
  // the slug doesn't escape its storage root.
  for (const segment of slug.split("/")) {
    if (segment === "" || segment.startsWith(".")) {
      return NextResponse.json(
        { error: "slug segments must not be empty or start with '.'" },
        { status: 400 },
      );
    }
  }
  const r = await spawnGbrain(["get", slug], { timeoutMs: 5_000 });
  if (r.code !== 0) {
    const notFound = /not found|no such page/i.test(r.stderr);
    return NextResponse.json(
      { error: r.stderr || `gbrain get exited ${r.code}` },
      { status: notFound ? 404 : 502 },
    );
  }
  return NextResponse.json(parseGetPage(r.stdout, slug));
}
