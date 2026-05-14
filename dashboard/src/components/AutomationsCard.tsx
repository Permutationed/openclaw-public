"use client";
import * as React from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
  Input,
  StatusDot,
  Separator,
} from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";

interface FlowRow {
  name: string;
  description: string;
  defaultCron: string | null;
  installed: boolean;
  enabled: boolean;
  cron: string | null;
  args: Record<string, unknown>;
  lastRunAt?: string;
  lastRunOk?: boolean;
  lastError?: string;
}

interface Payload {
  defaultNotify?: { channel: string; recipient: string };
  flows: FlowRow[];
}

export function AutomationsCard() {
  const [data, setData] = React.useState<Payload | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [chatId, setChatId] = React.useState("");
  // E1-17: track network failures so an empty-looking card during outage is distinguishable.
  const [refreshErr, setRefreshErr] = React.useState<string | null>(null);
  const [actionErr, setActionErr] = React.useState<string | null>(null);
  // E1-16: ask before destructive uninstall.
  const [pendingUninstall, setPendingUninstall] = React.useState<string | null>(null);
  // Hydrate chatId from server only the first time. Without this the input
  // gets clobbered to the server value every time refresh runs (after each
  // install/enable/disable click), wiping unsaved user edits.
  const chatIdHydrated = React.useRef(false);

  const refresh = React.useCallback(async () => {
    try {
      const r = await fetch("/api/flows/automations", { cache: "no-store" });
      if (!r.ok) {
        setRefreshErr(`automations http ${r.status}`);
        return;
      }
      const p = (await r.json()) as Payload;
      setData(p);
      setRefreshErr(null);
      if (!chatIdHydrated.current && p.defaultNotify?.recipient) {
        setChatId(p.defaultNotify.recipient);
        chatIdHydrated.current = true;
      }
    } catch (err) {
      // E1-17: surface error rather than silently leaving "0/0 cron flows".
      setRefreshErr(String((err as Error)?.message ?? err));
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const post = React.useCallback(
    async (body: Record<string, unknown>) => {
      setBusy(true);
      setActionErr(null);
      try {
        // E1-16: check response status; if POST fails, surface the error
        // instead of silently refreshing (which makes the failure invisible).
        const res = await fetch("/api/flows/automations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          let msg = `automations http ${res.status}`;
          try {
            const j = await res.json();
            if (j?.error) msg = String(j.error);
          } catch {
            /* ignore */
          }
          setActionErr(msg);
        }
      } catch (err) {
        setActionErr(String((err as Error)?.message ?? err));
      } finally {
        setBusy(false);
        await refresh();
      }
    },
    [refresh],
  );

  // E1-16: inline two-stage uninstall confirmation; first click sets pending,
  // second commits.
  const requestUninstall = React.useCallback(
    (name: string) => {
      if (pendingUninstall !== name) {
        setPendingUninstall(name);
        return;
      }
      setPendingUninstall(null);
      void post({ action: "uninstall", name });
    },
    [pendingUninstall, post],
  );

  const installAll = () => post({ action: "install_all" });
  const setDefaultNotify = () =>
    post({
      action: "set_default_notify",
      defaultNotify: chatId.trim()
        ? { channel: "telegram", recipient: chatId.trim() }
        : undefined,
    });

  const cronFlows = (data?.flows ?? []).filter((f) => f.defaultCron);
  const onDemandFlows = (data?.flows ?? []).filter((f) => !f.defaultCron);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Automations</CardTitle>
        <Pill variant="default" className="text-[10px]">
          {cronFlows.filter((f) => f.installed && f.enabled).length}/
          {cronFlows.length} cron flows enabled
        </Pill>
      </CardHeader>
      <CardContent className="space-y-3">
        {(refreshErr || actionErr) && (
          <div className="text-xs text-red-400">
            {actionErr || refreshErr}
          </div>
        )}
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-400 shrink-0">
            Default Telegram chatId
          </span>
          <Input
            value={chatId}
            onChange={(e) => setChatId(e.target.value)}
            placeholder="e.g. 12345678"
            className="font-mono text-xs"
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={setDefaultNotify}
          >
            save
          </Button>
        </div>
        <Button size="sm" disabled={busy} onClick={installAll}>
          Install all default crons
        </Button>
        <Separator />
        <div>
          <div className="text-xs uppercase tracking-wider text-zinc-500 pb-1">
            Cron flows
          </div>
          <ul className="space-y-1">
            {cronFlows.map((f) => (
              <FlowLine
                key={f.name}
                f={f}
                busy={busy}
                post={post}
                pendingUninstall={pendingUninstall === f.name}
                onUninstallClick={requestUninstall}
              />
            ))}
          </ul>
        </div>
        <Separator />
        <div>
          <div className="text-xs uppercase tracking-wider text-zinc-500 pb-1">
            On-demand
          </div>
          <ul className="space-y-1">
            {onDemandFlows.map((f) => (
              <li
                key={f.name}
                className="flex items-center justify-between text-xs gap-3"
              >
                <span className="font-mono text-zinc-300">{f.name}</span>
                <span className="text-zinc-500 truncate flex-1">
                  {f.description}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}

function FlowLine({
  f,
  busy,
  post,
  pendingUninstall,
  onUninstallClick,
}: {
  f: FlowRow;
  busy: boolean;
  post: (b: Record<string, unknown>) => Promise<void>;
  pendingUninstall: boolean;
  onUninstallClick: (name: string) => void;
}) {
  const status: "ok" | "warn" | "error" | "unknown" = !f.installed
    ? "unknown"
    : !f.enabled
      ? "warn"
      : f.lastRunOk === false
        ? "error"
        : "ok";
  return (
    <li className="flex items-center gap-2 text-xs">
      <StatusDot status={status} />
      <span className="font-mono text-zinc-300 w-44 shrink-0 truncate">
        {f.name}
      </span>
      <span className="font-mono text-zinc-500 w-28 shrink-0 truncate">
        {f.cron ?? "—"}
      </span>
      <span className="text-zinc-500 flex-1 truncate">
        {f.lastRunAt ? `last ${new Date(f.lastRunAt).toLocaleString()}` : f.description}
        {f.lastError ? ` — ${f.lastError.slice(0, 80)}` : ""}
      </span>
      {!f.installed ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => post({ action: "install", name: f.name })}
        >
          install
        </Button>
      ) : f.enabled ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => post({ action: "disable", name: f.name })}
        >
          disable
        </Button>
      ) : (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => post({ action: "enable", name: f.name })}
        >
          enable
        </Button>
      )}
      {f.installed ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => onUninstallClick(f.name)}
        >
          {pendingUninstall ? "confirm?" : "uninstall"}
        </Button>
      ) : null}
    </li>
  );
}
