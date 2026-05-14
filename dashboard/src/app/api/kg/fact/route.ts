import { NextResponse } from "next/server";
import { slugify } from "@/lib/utils";
import { ensureBooted } from "@/server/boot";
import { withRouteAuth } from "@/lib/route-auth";
import { gbrainPut, invalidateGbrainStatsCache } from "@/lib/gbrain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  const body = (await req.json().catch(() => ({}))) as {
    title?: unknown;
    content?: unknown;
  };
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!title || !content) {
    return NextResponse.json({ error: "title and content required" }, { status: 400 });
  }
  const slug = `dashboard-fact-${slugify(title)}-${Date.now()}`;
  const r = await gbrainPut({
    slug,
    frontmatter: {
      title,
      type: "dashboard_fact",
      source: "dashboard",
      createdAt: new Date().toISOString(),
    },
    body: content,
  });
  invalidateGbrainStatsCache();
  if (r.code !== 0) {
    return NextResponse.json(
      { error: r.stderr || `gbrain exited ${r.code}`, slug },
      { status: 500 },
    );
  }
  return NextResponse.json({ ok: true, slug });
});
