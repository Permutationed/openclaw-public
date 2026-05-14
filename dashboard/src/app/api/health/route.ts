export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { env } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { gatewayHealth } from "@/lib/gateway";
import { getAudit } from "@/lib/audit-log";
import { appendEvent } from "@/server/audit";
import { spawnGbrain, parseDoctor } from "@/lib/gbrain";
import { shouldAuditHealth } from "@/lib/audit-guard";
import { requireRouteAuth } from "@/lib/route-auth";
import type { HealthReport } from "@/lib/types";

const startedAt = Date.now();

// D-88: Last time we wrote a GATEWAY_HEALTH audit event. The audit page polls
// /api/health frequently; throttle to at most one event per minute so the audit
// DB doesn't bloat with redundant entries.
let lastHealthAuditAt = 0;
const HEALTH_AUDIT_THROTTLE_MS = 60_000;
function shouldRecordHealthAudit(): boolean {
  const now = Date.now();
  if (now - lastHealthAuditAt < HEALTH_AUDIT_THROTTLE_MS) return false;
  lastHealthAuditAt = now;
  return true;
}

async function checkGateway(): Promise<"connected" | "disconnected" | "unknown"> {
  // 2s ceiling so a wedged gateway can't stall /health for the full
  // gatewayHealth default (>30s in some configurations) and break the
  // monitoring contract that this route is supposed to satisfy.
  try {
    const r = await Promise.race<{ ok?: boolean } | null>([
      gatewayHealth().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    return r?.ok ? "connected" : "disconnected";
  } catch {
    return "disconnected";
  }
}

async function checkQdrant(): Promise<"ok" | "error" | "unknown"> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1000);
  try {
    const r = await fetch(env.QDRANT_URL + "/healthz", {
      signal: ctrl.signal,
      cache: "no-store",
    });
    return r.ok ? "ok" : "error";
  } catch {
    return "error";
  } finally {
    clearTimeout(t);
  }
}

function checkAudit(): "ok" | "error" {
  try {
    getAudit();
    return "ok";
  } catch {
    return "error";
  }
}

async function checkLeadsDb(): Promise<"ok" | "missing" | "error"> {
  try {
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    return existsSync(join(env.HOME, ".openclaw", "dashboard", "leads.sqlite"))
      ? "ok"
      : "missing";
  } catch {
    return "error";
  }
}

function checkWatcher(): "running" | "stopped" {
  try {
    const w = (globalThis as unknown as { __openclawWatcher?: unknown })
      .__openclawWatcher;
    return w ? "running" : "stopped";
  } catch {
    return "stopped";
  }
}

function hasExplicitAuthContext(req: Request): boolean {
  const cookie = req.headers.get("cookie") || "";
  return (
    req.headers.has("authorization") ||
    req.headers.has("origin") ||
    req.headers.has("referer") ||
    /(?:^|;\s*)openclaw_session=/.test(cookie)
  );
}

async function checkGbrain(): Promise<{
  status: HealthReport["gbrain"];
  healthScore?: number;
}> {
  try {
    const r = await spawnGbrain(["doctor", "--json", "--fast"], {
      timeoutMs: 4_000,
    });
    if (r.code !== 0 && !r.stdout) {
      return { status: "error" };
    }
    const d = parseDoctor(r.stdout);
    const status: HealthReport["gbrain"] =
      d.status === "ok"
        ? "ok"
        : d.status === "warnings"
          ? "warn"
          : d.status === "error"
            ? "error"
            : "unknown";
    return { status, healthScore: d.healthScore };
  } catch {
    return { status: "error" };
  }
}

export async function GET(req: Request) {
  // D-93: The detailed health report includes operational posture
  // (gateway, qdrant URL, gbrain health score, leadsDb status). Require
  // auth for the detail; unauthenticated callers get a thin is-up probe
  // suitable for HTTP-status-only uptime monitors.
  const guard = requireRouteAuth(req);
  if (!guard.ok) {
    if (hasExplicitAuthContext(req)) {
      return guard.response;
    }
    // BUG_AUDIT #138: previously this returned `{ok: true}` even
    // though the server hadn't actually evaluated any health
    // dependencies — uptime monitors interpreted the 200 as
    // "healthy" when in reality nothing had been checked. Return a
    // distinct payload that asserts only "process is alive" and
    // explicitly does NOT claim `ok: true`.
    return Response.json(
      { alive: true, scope: "liveness-only" },
      { status: 200 },
    );
  }
  try {
    await ensureBooted();
  } catch {
    // ignore boot errors so health stays responsive
  }

  const [gateway, qdrant, gbrain, leadsDb] = await Promise.all([
    checkGateway(),
    checkQdrant(),
    checkGbrain(),
    checkLeadsDb(),
  ]);
  const audit = checkAudit();
  const watcher = checkWatcher();

  // Qdrant is decommissioned in favor of gbrain-based KG; treat its absence
  // as warn rather than failed so monitoring tools don't trigger on a
  // documented migration step.
  const report: HealthReport = {
    ok:
      gateway !== "disconnected" &&
      audit === "ok" &&
      gbrain.status !== "error",
    port: env.PORT,
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    gateway,
    qdrant,
    audit,
    watcher,
    gbrain: gbrain.status,
    gbrainHealthScore: gbrain.healthScore,
    leadsDb,
  };

  // D-88: Throttle audit writes to at most one per minute. The audit page
  // polls /api/health on a tight cadence; without throttling the audit DB
  // accumulates one event per poll.
  if (shouldAuditHealth(req) && shouldRecordHealthAudit()) {
    appendEvent({
      ts: Date.now(),
      kind: "GATEWAY_HEALTH",
      what: `gateway ${gateway} · gbrain ${gbrain.status}`,
      actor: "system",
      meta: { ok: report.ok, uptime: report.uptime },
    });
  }

  // 503 when any critical dep is broken so HTTP-status-only uptime monitors see the right state.
  return Response.json(report, { status: report.ok ? 200 : 503 });
}
