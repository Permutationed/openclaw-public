import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { appendTopic, listTopics } from "@/lib/x/post-prompts";
import { withRouteAuth, requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const topics = await listTopics();
  return NextResponse.json({ topics });
}

interface PostBody {
  topic?: string;
  topics?: string[];
}

// BUG_AUDIT #073: previously a single POST could append thousands of
// topics, each unbounded length — a gigabyte of "topic" text would be
// happily accepted and persisted. Cap per-request count, per-topic
// length, and dedupe within the request.
const MAX_TOPICS_PER_REQUEST = 100;
const MAX_TOPIC_CHARS = 280;

export const POST = withRouteAuth(async (req) => {
  await ensureBooted();
  const body = (await req.json().catch(() => ({}))) as PostBody;
  const topicsRaw = body.topics;
  const list: string[] =
    Array.isArray(topicsRaw)
      ? topicsRaw
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => t.trim())
          .filter((t) => t.length <= MAX_TOPIC_CHARS)
      : [];
  if (typeof body.topic === "string" && body.topic.trim()) {
    const t = body.topic.trim();
    if (t.length <= MAX_TOPIC_CHARS) list.unshift(t);
  }
  // Dedupe (case-insensitive) within request and cap count.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const t of list) {
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(t);
    if (deduped.length >= MAX_TOPICS_PER_REQUEST) break;
  }
  if (deduped.length === 0) {
    return NextResponse.json({ error: "topic or topics[] required" }, { status: 400 });
  }
  const created = [];
  for (const t of deduped) created.push(await appendTopic(t));
  return NextResponse.json({ ok: true, created });
});
