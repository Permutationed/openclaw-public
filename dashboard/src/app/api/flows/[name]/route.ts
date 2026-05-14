import { NextResponse } from "next/server";
import { ensureBooted } from "@/server/boot";
import { FLOWS } from "@/lib/flows/registry";
import { withRouteAuth } from "@/lib/route-auth";
import { boundedJsonBody, respondError } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * [D-B2 D-37] Per-(flow, workspace) concurrency cap.
 *
 * Without this, a token-holder (or compromised token) could fire repeated
 * POSTs to `/api/flows/ship_via_claude_code` and spawn N concurrent Claude
 * subprocesses, saturating CPU/RAM and stalling the dashboard. Each flow
 * run is potentially minutes long; serializing per (name, workspace) makes
 * the route honor the same single-instance contract the in-process
 * scheduler enforces (see lib/flows/scheduler.ts inFlight). Different
 * workspaces are still independent, so multi-repo setups aren't blocked.
 *
 * Returns 429 with the in-flight start time when contended; clients can
 * retry after the running flow completes. We deliberately do NOT join the
 * existing run (returning the in-flight result) because callers are passing
 * different `args`; merging would silently apply the FIRST caller's args
 * to subsequent callers' expected runs.
 */
const inFlight = new Map<string, { startedAt: number }>();

function flowLockKey(name: string, args: Record<string, unknown>): string {
  // Coerce workspace-ish args to a stable string. Most flows use `workspace`;
  // memory_audit / daily_brief don't, in which case the lock is per-flow.
  const ws = typeof args.workspace === "string" ? args.workspace : "";
  return `${name}:${ws}`;
}

export const POST = withRouteAuth(async (
  req: Request,
  ctx: { params: Promise<{ name: string }> },
) => {
  await ensureBooted();
  const { name } = await ctx.params;
  const flow = FLOWS[name];
  if (!flow) {
    return NextResponse.json(
      { error: `unknown flow: ${name}` },
      { status: 404 },
    );
  }
  // BUG_AUDIT #010: previously called `req.text()` without a streaming
  // cap before JSON.parse, so a multi-MB chunked body could pin memory
  // before the per-(flow, workspace) concurrency guard ever ran. Use
  // `boundedJsonBody` (256 KB cap) to stream-cancel oversize bodies.
  // Empty body is still tolerated for flows whose run() ignores `args`
  // (memory_audit, daily_brief, etc.); we detect it via Content-Length
  // before invoking the bound reader because `JSON.parse("")` throws.
  let args: Record<string, unknown> = {};
  let bodyEmpty = false;
  const clHeader = req.headers.get("content-length");
  const clNum = clHeader === null ? null : Number(clHeader);
  if (clHeader !== null && (!Number.isFinite(clNum) || (clNum as number) < 0)) {
    return NextResponse.json(
      { error: "invalid Content-Length" },
      { status: 400 },
    );
  }
  if (clHeader !== null && clNum === 0) {
    bodyEmpty = true;
  } else {
    const parsed = await boundedJsonBody<Record<string, unknown>>(req, 256_000);
    if (!parsed.ok) {
      // Preserve the prior 400 wording for the JSON-parse path so existing
      // callers (and the registry's own dispatch UI) keep matching error
      // strings; surface the bound's own message for 413 / 400-CL cases.
      if (parsed.status === 400 && parsed.error === "invalid JSON") {
        return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
      }
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    args = parsed.body ?? {};
  }
  // Surface "empty body for an args-required flow" loudly. The flow
  // registry doesn't (yet) declare required args, so this is best-effort:
  // if the flow has any keys in its `defaultArgs`, an empty body is
  // probably caller error rather than intent.
  if (bodyEmpty) {
    const defaults = (flow as { defaultArgs?: Record<string, unknown> }).defaultArgs;
    if (defaults && Object.keys(defaults).length > 0) {
      return NextResponse.json(
        { error: `flow ${name} requires args; got empty body` },
        { status: 400 },
      );
    }
  }
  const lockKey = flowLockKey(name, args);
  const running = inFlight.get(lockKey);
  if (running) {
    return NextResponse.json(
      {
        error: `flow ${name} already running for this workspace`,
        startedAt: new Date(running.startedAt).toISOString(),
        ageMs: Date.now() - running.startedAt,
        retryHint: "wait for the running invocation to complete or use a different workspace",
      },
      { status: 429 },
    );
  }
  inFlight.set(lockKey, { startedAt: Date.now() });
  try {
    const result = await flow.run(args);
    return NextResponse.json(result);
  } catch (err) {
    // BUG_AUDIT #048: redact internal flow error detail. Flows wrap
    // Claude/Playwright/git subprocesses whose error strings can
    // include absolute paths and vendor stack frames.
    return respondError(500, "flow execution failed", err);
  } finally {
    inFlight.delete(lockKey);
  }
});
