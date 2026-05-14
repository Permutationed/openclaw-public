import { NextResponse } from "next/server";
import { join } from "node:path";
import { env } from "@/lib/env";
import { openLeadsDb } from "@/lib/leads/db";
import { withRouteAuth } from "@/lib/route-auth";
import { appendEvent } from "@/server/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface MuteBody {
  pattern?: unknown;
  patternType?: unknown;
  ttlHours?: unknown;
  remove?: unknown;
}

const VALID_PATTERN_TYPES = new Set<"sender" | "domain" | "regex">([
  "sender",
  "domain",
  "regex",
]);

export const GET = withRouteAuth(async () => {
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    return NextResponse.json({ ok: true, mutes: db.listMutes() });
  } finally {
    db.close();
  }
});

export const POST = withRouteAuth(async (req) => {
  const body = (await req.json().catch(() => ({}))) as MuteBody;
  const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
  const db = openLeadsDb(dbPath);
  try {
    // validate enum + numeric range BEFORE touching the DB so
    // bad input returns 400 instead of crashing on the SQLite CHECK
    // constraint or invalid Date.
    if (typeof body.remove === "number" && Number.isFinite(body.remove)) {
      db.removeMute(body.remove);
      return NextResponse.json({ ok: true, mutes: db.listMutes() });
    }
    const pattern =
      typeof body.pattern === "string" ? body.pattern.trim() : "";
    const patternType =
      typeof body.patternType === "string"
        ? (body.patternType as "sender" | "domain" | "regex")
        : null;
    if (!pattern || !patternType) {
      return NextResponse.json(
        { ok: false, error: "pattern and patternType required" },
        { status: 400 },
      );
    }
    if (!VALID_PATTERN_TYPES.has(patternType)) {
      return NextResponse.json(
        { ok: false, error: "patternType must be sender|domain|regex" },
        { status: 400 },
      );
    }
    if (patternType === "regex") {
      // B-12: bound regex complexity. The mute matcher runs every stored
      // regex against every inbound sender on every sweep, so a
      // pathological backtracker (e.g. `^(a+)+$`) can hang the loop and
      // delay/prevent classification of later mail. Reject patterns
      // that are obviously dangerous BEFORE persisting.
      const complexity = checkRegexComplexity(pattern);
      if (!complexity.ok) {
        return NextResponse.json(
          { ok: false, error: complexity.error },
          { status: 400 },
        );
      }
      try {
        new RegExp(pattern, "i");
      } catch {
        return NextResponse.json(
          { ok: false, error: "invalid regex pattern" },
          { status: 400 },
        );
      }
    }
    let ttlHours: number | undefined;
    if (body.ttlHours !== undefined && body.ttlHours !== null) {
      const t = Number(body.ttlHours);
      if (!Number.isFinite(t) || t <= 0 || t > 24 * 365) {
        return NextResponse.json(
          { ok: false, error: "ttlHours must be a positive finite number ≤ 8760" },
          { status: 400 },
        );
      }
      ttlHours = t;
    }
    db.addMute({ pattern, patternType, ttlHours });
    // B-6: the mute is already persisted to leads.sqlite — a failed
    // audit append must not propagate after the user-visible state
    // changed, otherwise the UI sees a 500 but the mute IS active.
    try {
      appendEvent({
        ts: Date.now(),
        kind: "lead.mute_add",
        what: `muted ${patternType}: ${pattern}`,
        actor: "user",
        meta: {
          pattern,
          patternType,
          ttlHours: ttlHours ?? null,
        },
      });
    } catch (err) {
      console.warn(
        "[leads/mute] audit append failed:",
        (err as Error).message,
      );
    }
    return NextResponse.json({ ok: true, mutes: db.listMutes() });
  } finally {
    db.close();
  }
});

/**
 * B-12: cheap structural check that rejects obviously catastrophic
 * regex patterns before they reach SQLite. The mute matcher loops
 * every stored regex against every inbound sender, so a backtracker
 * can wedge the entire sweep.
 *
 * Heuristics (intentionally conservative — false positives are fine,
 * because the user can still mute via `sender` or `domain` patterns):
 *   - Pattern length capped at 256 chars.
 *   - Reject nested quantifiers like `(a+)+`, `(.*)*`, `(a*)+`, etc.
 *     These are the textbook ReDoS pathological forms.
 *   - Reject more than 6 quantifiers total (`*`, `+`, `?`, `{n,}`)
 *     so a long alternation of quantified groups can't compound.
 */
export function checkRegexComplexity(
  pattern: string,
): { ok: true } | { ok: false; error: string } {
  if (typeof pattern !== "string") {
    return { ok: false, error: "regex pattern must be a string" };
  }
  if (pattern.length > 256) {
    return {
      ok: false,
      error: "regex pattern too long (max 256 chars)",
    };
  }
  // Nested-quantifier heuristic: a closing group `)` followed by a
  // quantifier when the group itself contains a quantifier. This catches
  // (a+)+, (.*)*, (a{1,3})*, etc.
  // Note: this is a syntactic guess — we don't fully parse the regex.
  const nestedQuant = /\([^()]*[+*?{][^()]*\)[+*?{]/;
  if (nestedQuant.test(pattern)) {
    return {
      ok: false,
      error:
        "regex has nested quantifiers (catastrophic-backtracking risk); use sender/domain mute or simplify",
    };
  }
  const quantifierCount = (pattern.match(/[+*?]|\{\d+,?\d*\}/g) ?? []).length;
  if (quantifierCount > 6) {
    return {
      ok: false,
      error: "regex has too many quantifiers (max 6); simplify or use sender/domain mute",
    };
  }
  return { ok: true };
}
