import { NextResponse, type NextRequest } from "next/server";
import { ensureBooted } from "@/server/boot";
import { FLOWS, listFlows } from "@/lib/flows/registry";
import {
  loadAutomations,
  mutateConfig,
  removeEntry,
  setEntry,
} from "@/lib/flows/automations-config";
import { requireRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // gate read of automation config too — exposes cron strings.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  const cfg = await loadAutomations();
  const flows = listFlows();
  return NextResponse.json({
    defaultNotify: cfg.defaultNotify,
    flows: flows.map((f) => {
      const entry = cfg.flows[f.name];
      return {
        ...f,
        installed: Boolean(entry),
        enabled: entry?.enabled ?? false,
        cron: entry?.cron ?? f.defaultCron,
        args: entry?.args ?? {},
        lastRunAt: entry?.lastRunAt,
        lastRunOk: entry?.lastRunOk,
        lastError: entry?.lastError,
      };
    }),
  });
}

interface PatchBody {
  action?:
    | "install"
    | "install_all"
    | "uninstall"
    | "enable"
    | "disable"
    | "set_default_notify"
    | "set_args"
    | "merge_args"
    | "set_cron";
  name?: string;
  args?: Record<string, unknown>;
  cron?: string | null;
  defaultNotify?: { channel: string; recipient: string };
  enabled?: boolean;
}

export async function POST(req: NextRequest) {
  // Mutating flow install/enable/disable + default notify rewrite must
  // be auth-gated (browser uses session cookie, CLI uses bearer).
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  await ensureBooted();
  let body: PatchBody = {};
  try {
    body = (await req.json()) as PatchBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const cfg = await loadAutomations();
  if (body.action === undefined && typeof body.enabled === "boolean") {
    if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
    const flow = FLOWS[body.name];
    if (!flow) return NextResponse.json({ error: "unknown flow" }, { status: 404 });
    const prior = cfg.flows[body.name];
    const next = await setEntry(body.name, {
      enabled: body.enabled,
      cron: prior?.cron ?? flow.defaultCron,
      args: prior?.args ?? {},
    });
    const entry = next.flows[body.name];
    return NextResponse.json({
      ...flow,
      installed: Boolean(entry),
      enabled: entry?.enabled ?? false,
      cron: entry?.cron ?? flow.defaultCron,
      args: entry?.args ?? {},
      lastRunAt: entry?.lastRunAt,
      lastRunOk: entry?.lastRunOk,
      lastError: entry?.lastError,
    });
  }
  switch (body.action) {
    case "set_default_notify": {
      // Validate shape before persist. A misshapen payload (string, array,
      // object missing channel/recipient) silently passes here and crashes
      // every flow that later does `String(defaultNotify.recipient)`.
      const dn = body.defaultNotify;
      if (
        !dn ||
        typeof dn !== "object" ||
        typeof (dn as { channel?: unknown }).channel !== "string" ||
        typeof (dn as { recipient?: unknown }).recipient !== "string"
      ) {
        return NextResponse.json(
          { error: "defaultNotify must be { channel: string, recipient: string }" },
          { status: 400 },
        );
      }
      // [D-5] Mutate-under-lock instead of mutating the cached object directly.
      await mutateConfig((draft) => {
        draft.defaultNotify = { channel: dn.channel, recipient: dn.recipient };
      });
      return NextResponse.json({ ok: true });
    }
    case "install_all": {
      // [D-5] Mutate-under-lock; previously raced with scheduler setEntry.
      await mutateConfig((draft) => {
        for (const [name, flow] of Object.entries(FLOWS)) {
          if (!flow.defaultCron) continue;
          if (draft.flows[name]) continue;
          draft.flows[name] = {
            enabled: true,
            cron: flow.defaultCron,
            args: {},
          };
        }
      });
      return NextResponse.json({ ok: true });
    }
    case "install": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      const flow = FLOWS[body.name];
      if (!flow) return NextResponse.json({ error: "unknown flow" }, { status: 404 });
      await setEntry(body.name, {
        enabled: true,
        cron: body.cron ?? flow.defaultCron,
        args: body.args ?? {},
      });
      return NextResponse.json({ ok: true });
    }
    case "uninstall": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      // [D-5] Use removeEntry helper that holds the mutex.
      await removeEntry(body.name);
      return NextResponse.json({ ok: true });
    }
    case "enable":
    case "disable": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      await setEntry(body.name, { enabled: body.action === "enable" });
      return NextResponse.json({ ok: true });
    }
    case "set_cron": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      await setEntry(body.name, { cron: body.cron ?? null });
      return NextResponse.json({ ok: true });
    }
    case "set_args": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      // `set_args` REPLACES the args object wholesale. Use `merge_args` to
      // shallow-merge (the previous code only had `set_args` and the API
      // shape made it look incremental — see bug-audit-2 set_args entry).
      await setEntry(body.name, { args: body.args ?? {} });
      return NextResponse.json({ ok: true });
    }
    case "merge_args": {
      if (!body.name) return NextResponse.json({ error: "name required" }, { status: 400 });
      // [D-5] Read-then-write done atomically inside mutateConfig so the
      // shallow merge doesn't lose a concurrent setEntry from the scheduler.
      const name = body.name;
      const incoming = body.args ?? {};
      await mutateConfig((draft) => {
        const prior = draft.flows[name]?.args ?? {};
        const next = draft.flows[name] ?? { enabled: false, cron: null, args: {} };
        draft.flows[name] = { ...next, args: { ...prior, ...incoming } };
      });
      return NextResponse.json({ ok: true });
    }
    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}
