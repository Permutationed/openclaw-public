import { NextResponse } from "next/server";
import { requireRouteAuth } from "@/lib/route-auth";
import {
  addKbEntry,
  newId,
  readKb,
  setKbStatus,
} from "@/lib/x-likes/store";
import { fetchSingleTweet } from "@/lib/x-likes/scraper";
import { parseFiniteInt } from "@/lib/safe-num";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

const clampLimit = (raw: string | null) =>
  parseFiniteInt(raw, DEFAULT_LIMIT, { min: 1, max: MAX_LIMIT });
const clampOffset = (raw: string | null) =>
  parseFiniteInt(raw, 0, { min: 0 });

/**
 * GET → list KB entries, paginated.
 *
 * Query params:
 *   - status=included|excluded   filter (optional)
 *   - limit=N (default 200, max 1000)
 *   - offset=N (default 0)
 *   - search=substring (case-insensitive, matches text + author)
 *
 * Returns `{ entries, total, limit, offset }` so the UI can render counts
 * and paginate without fetching the whole corpus (fixes A5-17).
 */
export async function GET(req: Request) {
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  const limit = clampLimit(url.searchParams.get("limit"));
  const offset = clampOffset(url.searchParams.get("offset"));
  const search = url.searchParams.get("search")?.toLowerCase().trim() ?? "";

  const all = await readKb();
  let filtered = status ? all.filter((e) => e.status === status) : all;
  if (search) {
    filtered = filtered.filter(
      (e) =>
        e.text.toLowerCase().includes(search) ||
        e.authorHandle.toLowerCase().includes(search),
    );
  }
  // Newest first (canonical order).
  filtered.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);

  return NextResponse.json({
    ok: true,
    entries: page,
    total,
    limit,
    offset,
  });
}

const ALLOWED_KB_ACTIONS = ["exclude", "reinclude", "add-by-url"] as const;
type KbAction = (typeof ALLOWED_KB_ACTIONS)[number];

interface KbActionBody {
  action?: string;
  /** id required for exclude/reinclude */
  id?: string;
  /** url required for add-by-url */
  url?: string;
}

function isAllowedKbAction(value: unknown): value is KbAction {
  return typeof value === "string" && (ALLOWED_KB_ACTIONS as readonly string[]).includes(value);
}

/** POST → exclude / re-include / add-by-url. */
export async function POST(req: Request) {
  // Browser-driven (VoiceSection): same-origin Origin is the right CSRF
  // defense for UI-driven mutations.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const body = (await req.json().catch(() => ({}))) as KbActionBody;

  if (!isAllowedKbAction(body.action)) {
    return NextResponse.json(
      { ok: false, error: `action must be one of: ${ALLOWED_KB_ACTIONS.join(", ")}` },
      { status: 400 },
    );
  }

  if (body.action === "exclude" || body.action === "reinclude") {
    if (!body.id || typeof body.id !== "string") {
      return NextResponse.json({ ok: false, error: "id (string) required" }, { status: 400 });
    }
    const target = body.action === "exclude" ? "excluded" : "included";
    const updated = await setKbStatus(body.id, target);
    if (!updated) {
      return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true, entry: updated });
  }

  // add-by-url
  if (typeof body.url !== "string" || !body.url.trim()) {
    return NextResponse.json({ ok: false, error: "url (string) required" }, { status: 400 });
  }
  let fetched;
  try {
    fetched = await fetchSingleTweet(body.url);
  } catch (err) {
    // BUG_AUDIT #082: previously the raw scraper error was returned in
    // the body — that exposes Playwright stack frames + browser
    // version detail. Log internally; send a generic public error.
    console.warn("[x-likes/kb] fetch failed:", (err as Error).message);
    return NextResponse.json(
      { ok: false, error: "fetch failed" },
      { status: 502 },
    );
  }
  if (!fetched) {
    // fetchSingleTweet now requires an exact tweetId match — no silent
    // import of an unrelated card from the page (fixes A5-13).
    return NextResponse.json(
      { ok: false, error: "tweet not found, deleted, protected, or URL malformed" },
      { status: 404 },
    );
  }
  const entry = await addKbEntry({
    id: newId(),
    tweetId: fetched.tweetId,
    text: fetched.text,
    authorHandle: fetched.authorHandle,
    source: "manual",
    status: "included",
    addedAt: new Date().toISOString(),
  });
  if (!entry) {
    return NextResponse.json(
      { ok: false, error: "tweet already in corpus" },
      { status: 409 },
    );
  }
  return NextResponse.json({ ok: true, entry });
}
