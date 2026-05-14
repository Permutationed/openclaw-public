import { NextResponse } from "next/server";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { selfCheckStateDir } from "@/lib/flows/self-check";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RunSummary {
  ts: string;
  passed?: number;
  failed?: number;
  escalated?: string[];
  fixes?: Array<{ id: string; prUrl?: string; ok: boolean }>;
}

/**
 * Lightweight runtime guard. The previous implementation cast
 * `parsed.summary` to `RunSummary` without checking — a corrupt summary
 * with `escalated: "string-not-array"` would silently flow downstream and
 * crash the UI's `escalated.map()` call. Reject malformed entries here.
 */
function asRunSummary(value: unknown): RunSummary | null {
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  if (typeof o.ts !== "string") return null;
  const out: RunSummary = { ts: o.ts };
  if (typeof o.passed === "number") out.passed = o.passed;
  if (typeof o.failed === "number") out.failed = o.failed;
  if (Array.isArray(o.escalated)) {
    out.escalated = o.escalated.filter((s): s is string => typeof s === "string");
  }
  if (Array.isArray(o.fixes)) {
    out.fixes = o.fixes
      .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object")
      .map((f) => ({
        id: typeof f.id === "string" ? f.id : "",
        prUrl: typeof f.prUrl === "string" ? f.prUrl : undefined,
        ok: f.ok === true,
      }))
      .filter((f) => f.id !== "");
  }
  return out;
}

interface CutoffShape {
  ts?: string;
  passed?: number;
  failed?: number;
}

/**
 * A#13: validate `last.json` shape before returning. Previously any
 * syntactically valid JSON was returned as-is — `"not-an-object"` would
 * flow into the UI and break consumers. Reject anything that isn't a
 * plain object with the optional `ts/passed/failed` typed fields.
 */
function asCutoff(value: unknown): CutoffShape | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const out: CutoffShape = {};
  if (o.ts !== undefined) {
    if (typeof o.ts !== "string") return null;
    out.ts = o.ts;
  }
  if (o.passed !== undefined) {
    if (typeof o.passed !== "number") return null;
    out.passed = o.passed;
  }
  if (o.failed !== undefined) {
    if (typeof o.failed !== "number") return null;
    out.failed = o.failed;
  }
  return out;
}

export const GET = withRouteAuth(async () => {
  const dir = selfCheckStateDir();
  let entries: string[] = [];
  try {
    entries = (await fsp.readdir(dir))
      .filter((f) => f.endsWith(".json") && f !== "last.json")
      .sort()
      .reverse()
      .slice(0, 7);
  } catch (err) {
    // A#13: only treat ENOENT as "no history yet"; surface other errors
    // (permission denied, EIO, etc) so they don't masquerade as success.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return NextResponse.json({ runs: [], cutoff: null });
    }
    console.warn(
      "[flows/self-check-history] readdir failed:",
      (err as Error).message,
    );
    return NextResponse.json(
      { error: "self-check state directory unreadable" },
      { status: 500 },
    );
  }
  const runs: RunSummary[] = [];
  for (const file of entries) {
    try {
      const parsed = JSON.parse(
        await fsp.readFile(join(dir, file), "utf8"),
      ) as { summary?: unknown };
      const summary = asRunSummary(parsed.summary);
      if (summary) runs.push(summary);
    } catch {
      /* skip */
    }
  }
  let cutoff: CutoffShape | null = null;
  try {
    const raw = await fsp.readFile(join(dir, "last.json"), "utf8");
    cutoff = asCutoff(JSON.parse(raw));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      // A#13: don't silently mask a malformed/unreadable last.json — the
      // UI deserves to know the cutoff banner is unavailable, not stale.
      console.warn(
        "[flows/self-check-history] last.json read failed:",
        (err as Error).message,
      );
    }
    /* leave null */
  }
  return NextResponse.json({ runs, cutoff });
});
