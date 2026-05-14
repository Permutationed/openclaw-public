"use client";
import * as React from "react";
import { Card, CardHeader, CardTitle, Separator, Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import {
  fetchReconciliationStatus,
  fetchReconciliationSources,
  runReconciliationNow,
  setReconciliationPaused,
  type ReconciliationResult,
  type ReconciliationStatus,
  type ReconciliationSources,
  type RunNowResponse,
  type PauseResponse,
} from "@/lib/settings/reconciliation-client";

type DaemonClient = {
  fetchStatus: (signal?: AbortSignal) => Promise<ReconciliationResult<ReconciliationStatus>>;
  fetchSources: (signal?: AbortSignal) => Promise<ReconciliationResult<ReconciliationSources>>;
  runNow: () => Promise<ReconciliationResult<RunNowResponse>>;
  setPaused: (paused: boolean) => Promise<ReconciliationResult<PauseResponse>>;
};

const DEFAULT_CLIENT: DaemonClient = {
  fetchStatus: fetchReconciliationStatus,
  fetchSources: fetchReconciliationSources,
  runNow: runReconciliationNow,
  setPaused: setReconciliationPaused,
};

export interface DaemonStatusCardProps {
  client?: DaemonClient;
  /** Override `Date.now()` for deterministic relative-time rendering in tests. */
  now?: number;
  /** Polling cadence in ms; defaults to 30s. */
  pollIntervalMs?: number;
  /** Click handler for the View audit log button; if absent the button is hidden. */
  onViewAuditLog?: () => void;
}

function isFiniteNumber(n: number | undefined | null): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/**
 * Floor-based relative time formatter. Bucketed so boundaries don't promote a
 * 44s delta to "1m ago" — see audit D-DSC-10.
 */
function formatRelative(iso: string | null | undefined, now: number): string {
  if (!iso || !isFiniteNumber(now)) return "—";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  const deltaMs = t - now;
  const future = deltaMs > 0;
  const absSec = Math.abs(deltaMs) / 1000;
  if (absSec < 45) return future ? "in seconds" : "just now";
  if (absSec < 60 * 60) {
    const m = Math.floor(absSec / 60);
    return future ? `in ${m}m` : `${m}m ago`;
  }
  if (absSec < 60 * 60 * 24) {
    const h = Math.floor(absSec / 3600);
    return future ? `in ${h}h` : `${h}h ago`;
  }
  const d = Math.floor(absSec / 86400);
  return future ? `in ${d}d` : `${d}d ago`;
}

function StatRow({
  label,
  children,
  accent,
}: {
  label: string;
  children: React.ReactNode;
  accent?: boolean;
}) {
  return (
    <div className="flex justify-between py-1 font-mono text-[12px]">
      <span className="text-ink-mute uppercase tracking-wider">{label}</span>
      <span className={accent ? "text-accent" : undefined}>{children}</span>
    </div>
  );
}

function SourceRow({
  label,
  ok,
  detail,
  testIdKey,
}: {
  label: string;
  ok: boolean;
  detail: string;
  testIdKey: string;
}) {
  return (
    <div
      data-source-status={testIdKey}
      className="flex justify-between py-1 font-mono text-[12px]"
    >
      <span className="text-ink-mute uppercase tracking-wider">{label}</span>
      <span className={ok ? "text-ok" : "text-err"}>{ok ? detail : "offline"}</span>
    </div>
  );
}

type Mutation = "run" | "pause";

export function DaemonStatusCard({
  client = DEFAULT_CLIENT,
  now,
  pollIntervalMs = 30_000,
  onViewAuditLog,
}: DaemonStatusCardProps) {
  const [status, setStatus] = React.useState<ReconciliationStatus | null>(null);
  const [sources, setSources] = React.useState<ReconciliationSources | null>(null);
  const [busy, setBusy] = React.useState<Mutation | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [degradedError, setDegradedError] = React.useState<string | null>(null);

  const refClient = React.useRef(client);
  refClient.current = client;
  /** Monotonic generation token — only the latest fetch's result is committed. */
  const refGen = React.useRef(0);
  /** Mount guard so a polling tick that resolves after unmount can't setState (L6). */
  const aliveRef = React.useRef(true);
  /** Per-tick AbortController so cleanup actually cancels the in-flight HTTP. */
  const refCtrl = React.useRef<AbortController | null>(null);

  const refreshAll = React.useCallback(async () => {
    refCtrl.current?.abort();
    const ctrl = new AbortController();
    refCtrl.current = ctrl;
    const myGen = ++refGen.current;
    const [statusR, sourcesR] = await Promise.allSettled([
      refClient.current.fetchStatus(ctrl.signal),
      refClient.current.fetchSources(ctrl.signal),
    ]);
    // L6: discard if generation moved on (a fresher refreshAll fired) OR
    // the component has unmounted. Without aliveRef, a polling tick that
    // resolves after the panel closes still calls setStatus/setSources.
    if (myGen !== refGen.current) return;
    if (!aliveRef.current) return;
    const errMsgs: string[] = [];
    if (statusR.status === "fulfilled") {
      setStatus(statusR.value.data);
      if (statusR.value.source === "stub-fallback" && statusR.value.error) {
        errMsgs.push(statusR.value.error);
      }
    } else {
      errMsgs.push(`status: ${(statusR.reason as Error).message ?? "fetch failed"}`);
    }
    if (sourcesR.status === "fulfilled") {
      setSources(sourcesR.value.data);
      if (sourcesR.value.source === "stub-fallback" && sourcesR.value.error) {
        errMsgs.push(sourcesR.value.error);
      }
    } else {
      errMsgs.push(`sources: ${(sourcesR.reason as Error).message ?? "fetch failed"}`);
    }
    setDegradedError(errMsgs.length ? errMsgs.join(" · ") : null);
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void refreshAll();
    const id = setInterval(() => void refreshAll(), pollIntervalMs);
    return () => {
      // Bump generation so any in-flight tick discards its result, and
      // flip aliveRef so the synchronous setState guards above also skip.
      refGen.current += 1;
      aliveRef.current = false;
      // Cancel the active HTTP fetch so it doesn't run to completion
      // after unmount.
      refCtrl.current?.abort();
      clearInterval(id);
    };
  }, [refreshAll, pollIntervalMs]);

  async function handleRunNow() {
    if (busy) return;
    setBusy("run");
    setActionError(null);
    try {
      await client.runNow();
      await refreshAll();
    } catch (err) {
      setActionError(`Run failed: ${(err as Error).message ?? String(err)}`);
    } finally {
      setBusy(null);
    }
  }

  async function handleTogglePause() {
    if (busy || !status) return;
    setBusy("pause");
    setActionError(null);
    const targetPaused = !status.paused;
    try {
      const r = await client.setPaused(targetPaused);
      setStatus((prev) =>
        prev ? { ...prev, paused: r.data.paused, running: !r.data.paused } : prev,
      );
      await refreshAll();
    } catch (err) {
      setActionError(`Pause failed: ${(err as Error).message ?? String(err)}`);
    } finally {
      setBusy(null);
    }
  }

  const tNow = isFiniteNumber(now) ? now : Date.now();
  const isLoading = status === null;
  const isPaused = status?.paused === true;
  const pillVariant: "ok" | "warn" | "err" | "default" = isLoading
    ? "default"
    : isPaused
      ? "warn"
      : status?.running
        ? "ok"
        : "err";
  const pillText = isLoading
    ? "loading"
    : isPaused
      ? "paused"
      : status?.running
        ? "running"
        : "stopped";

  const pauseDisabled = busy !== null || isLoading;
  const pauseLabel = isLoading
    ? "Pause daemon"
    : busy === "pause"
      ? isPaused
        ? "Resuming…"
        : "Pausing…"
      : isPaused
        ? "Resume daemon"
        : "Pause daemon";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Reconciliation daemon</CardTitle>
        <Pill variant={pillVariant}>{pillText}</Pill>
      </CardHeader>
      <div className="px-4 py-3">
        {(degradedError || actionError) && (
          <div
            role="status"
            data-degraded-banner
            className="mb-2 border-2 border-warn bg-surface-2 px-3 py-1.5 font-mono text-[11px] text-ink"
          >
            {actionError ? (
              <span className="text-err">{actionError}</span>
            ) : (
              <>
                <span className="text-warn font-bold">DEGRADED:</span>{" "}
                <span>{degradedError}</span>
              </>
            )}
          </div>
        )}

        <SourceRow
          label="Qwen"
          ok={status?.qwen.ok ?? false}
          detail={
            status?.qwen
              ? `${status.qwen.ok ? "running · " : ""}${status.qwen.model}`
              : "—"
          }
          testIdKey="qwen"
        />
        <SourceRow
          label="Granola"
          ok={status?.granola.ok ?? false}
          detail={
            status?.granola
              ? status.granola.ok
                ? `connected · synced ${formatRelative(status.granola.lastSyncAt, tNow)}`
                : "disconnected"
              : "—"
          }
          testIdKey="granola"
        />
        <SourceRow
          label="Hyper"
          ok={sources?.hyper.ok ?? false}
          detail={sources?.hyper.detail ?? (sources?.hyper.ok ? "connected" : "—")}
          testIdKey="hyper"
        />
        <SourceRow
          label="Outlook"
          ok={status?.outlook.ok ?? false}
          detail={
            status?.outlook
              ? status.outlook.ok
                ? `${status.outlook.accounts} account${status.outlook.accounts === 1 ? "" : "s"}`
                : "disconnected"
              : "—"
          }
          testIdKey="outlook"
        />
        <SourceRow
          label="Calendar"
          ok={sources?.calendar.ok ?? false}
          detail={sources?.calendar.detail ?? (sources?.calendar.ok ? "connected" : "—")}
          testIdKey="calendar"
        />

        <Separator className="my-2" />

        <StatRow label="Cycle interval">
          every {status?.cycleIntervalMinutes ?? 15} min
        </StatRow>
        <StatRow label="Last cycle">
          {formatRelative(status?.lastCycleAt ?? null, tNow)}
        </StatRow>
        <StatRow label="Next cycle">
          {isPaused ? "—" : formatRelative(status?.nextCycleAt ?? null, tNow)}
        </StatRow>
        <StatRow label="Cycles today">{status?.cyclesToday ?? 0}</StatRow>
        <StatRow label="Auto-corrects today" accent>
          {status?.autoCorrectsToday ?? 0} applied
        </StatRow>
        <StatRow label="Hyper Qs answered" accent>
          {status?.hyperQuestionsAnsweredToday ?? 0} today
        </StatRow>

        <div className="mt-3 pt-3 border-t border-border-soft flex flex-wrap gap-1.5">
          <Button
            size="sm"
            disabled={busy !== null}
            aria-busy={busy === "run"}
            onClick={() => void handleRunNow()}
          >
            {busy === "run" ? "Running…" : "Run now"}
          </Button>
          {onViewAuditLog && (
            <Button size="sm" onClick={() => onViewAuditLog()}>
              View audit log
            </Button>
          )}
          <Button
            size="sm"
            disabled={pauseDisabled}
            aria-busy={busy === "pause"}
            onClick={() => void handleTogglePause()}
          >
            {pauseLabel}
          </Button>
        </div>
      </div>
    </Card>
  );
}
