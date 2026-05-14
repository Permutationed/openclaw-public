/**
 * GET /api/email/todo
 *
 * Returns the ranked "To Do Today" actions for the email page. Read-only —
 * pulls candidates from leads.sqlite and asks Bedrock for short briefs
 * (cached for 1 hour). Wrapped with `withRouteAuth` so it honors the same
 * bearer/session/local-trusted modes as the rest of the dashboard.
 */

import { NextResponse } from "next/server";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withRouteAuth } from "@/lib/route-auth";
import { openLeadsDb } from "@/lib/leads/db";
import { getTopActions } from "@/lib/email/todo";
import type { BedrockInvoke } from "@/lib/email/ai-draft";
import { parseFiniteInt } from "@/lib/safe-num";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_LIMIT = 10;
const DEFAULT_LIMIT = 4;

/**
 * A#3: GET must be read-only. Inject a Bedrock `invoke` that throws so
 * `getTopActions` cannot reach the model on a cache miss; the lib catches
 * the throw, falls back to a deterministic brief, and (critically) does
 * NOT mutate the cache or record Bedrock usage in the throw branch.
 *
 * Also drops the per-GET `appendEvent` audit write — a GET should not
 * append events on every render. (Real refresh paths happen via POST
 * routes that explicitly opt into spend + audit.)
 */
const cacheOnlyInvoke: BedrockInvoke = async () => {
  throw new Error("todo brief regeneration disabled on GET (cache-only)");
};

export const GET = withRouteAuth(async (req) => {
  const url = new URL(req.url);
  const rawLimit = url.searchParams.get("limit");
  // Reject obviously bad input (e.g. "?limit=abc") with 400 — parseFiniteInt
  // would otherwise silently fall back, masking the typo.
  if (rawLimit !== null && !/^-?\d+$/.test(rawLimit.trim())) {
    return NextResponse.json(
      { error: "limit must be an integer" },
      { status: 400 },
    );
  }
  const limit = parseFiniteInt(rawLimit, DEFAULT_LIMIT, {
    min: 1,
    max: MAX_LIMIT,
  });

  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    const actions = await getTopActions(limit, { db, invoke: cacheOnlyInvoke });
    return NextResponse.json({ actions });
  } catch (err) {
    console.warn("[email/todo] aggregation failed:", (err as Error).message);
    return NextResponse.json(
      { error: "todo aggregation failed" },
      { status: 500 },
    );
  } finally {
    db.close();
  }
});
