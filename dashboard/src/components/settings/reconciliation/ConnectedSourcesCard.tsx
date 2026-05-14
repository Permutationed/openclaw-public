"use client";
import * as React from "react";
import { Card, CardHeader, CardTitle, Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import {
  fetchReconciliationSources,
  type ReconciliationResult,
  type ReconciliationSources,
  type SourceStatus,
} from "@/lib/settings/reconciliation-client";

type SourcesClient = {
  fetchSources: () => Promise<ReconciliationResult<ReconciliationSources>>;
};

const DEFAULT_CLIENT: SourcesClient = {
  fetchSources: fetchReconciliationSources,
};

type SourceKey = keyof ReconciliationSources;

const SOURCE_DEFS: Array<{ key: SourceKey; label: string }> = [
  { key: "hyper", label: "Hyper" },
  { key: "granola", label: "Granola MCP" },
  { key: "qwen", label: "Qwen" },
  { key: "outlook", label: "Outlook" },
  { key: "calendar", label: "Google Calendar" },
  { key: "x", label: "LinkedIn" },
];

type CellState = "loading" | "ok" | "offline";

function SourceCell({
  cellKey,
  label,
  state,
  detail,
}: {
  cellKey: string;
  label: string;
  state: CellState;
  detail: string;
}) {
  // Borders: applied responsively. md:border-r on first 2 cells per row of 3,
  // md:border-b on rows that aren't the bottom row. On mobile (default) we
  // want a bottom border between every cell except the very last one.
  const idx = SOURCE_DEFS.findIndex((d) => d.key === cellKey);
  const isLast = idx === SOURCE_DEFS.length - 1;
  const colMd = idx % 3; // 0,1,2,0,1,2
  const rowMd = Math.floor(idx / 3);
  const lastRowMd = Math.floor((SOURCE_DEFS.length - 1) / 3);
  const mdBorderR = colMd !== 2 ? "md:border-r" : "md:border-r-0";
  const mdBorderB = rowMd !== lastRowMd ? "md:border-b" : "md:border-b-0";
  const mobileBorderB = isLast ? "" : "border-b";
  const pillVariant = state === "loading" ? "default" : state === "ok" ? "ok" : "err";
  const pillText = state === "loading" ? "loading" : state === "ok" ? "connected" : "offline";
  return (
    <div
      data-source-cell={cellKey}
      data-source-state={state}
      className={`px-4 py-3 ${mobileBorderB} ${mdBorderR} ${mdBorderB} border-border-soft`}
    >
      <div className="flex items-center justify-between mb-1.5">
        <div className="text-[13px] font-bold text-ink">{label}</div>
        <Pill data-status-pill variant={pillVariant}>
          {pillText}
        </Pill>
      </div>
      <div className="font-mono text-[11px] text-ink-soft">{detail}</div>
    </div>
  );
}

export interface ConnectedSourcesCardProps {
  client?: SourcesClient;
  pollIntervalMs?: number;
  onAddMcpServer?: () => void;
  /** Surface a stub-fallback / fetch error. */
  onError?: (msg: string | null) => void;
}

export function ConnectedSourcesCard({
  client = DEFAULT_CLIENT,
  pollIntervalMs = 30_000,
  onAddMcpServer,
  onError,
}: ConnectedSourcesCardProps) {
  const [sources, setSources] = React.useState<ReconciliationSources | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [stubFallback, setStubFallback] = React.useState<string | null>(null);
  const refOnError = React.useRef(onError);
  refOnError.current = onError;

  React.useEffect(() => {
    let alive = true;
    const refresh = async () => {
      // Pause polling when the tab is hidden — saves requests + battery.
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      try {
        const r = await client.fetchSources();
        if (!alive) return;
        setSources(r.data);
        setLoadError(null);
        if (r.source === "stub-fallback" && r.error) {
          setStubFallback(r.error);
          refOnError.current?.(r.error);
        } else {
          setStubFallback(null);
          refOnError.current?.(null);
        }
      } catch (err) {
        if (!alive) return;
        const msg = (err as Error).message ?? String(err);
        setLoadError(msg);
        refOnError.current?.(msg);
      }
    };
    void refresh();
    const id = setInterval(() => void refresh(), pollIntervalMs);
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refresh();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVis);
    }
    return () => {
      alive = false;
      clearInterval(id);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVis);
      }
    };
  }, [client, pollIntervalMs]);

  function handleAddMcpServer() {
    if (onAddMcpServer) {
      onAddMcpServer();
      return;
    }
    // Non-blocking: surface a transient inline notice instead of window.alert.
    setLoadError(
      "MCP server registration ships with the reconciliation daemon (Stream E).",
    );
  }

  function cellStateFor(key: SourceKey): { state: CellState; detail: string } {
    if (sources === null) return { state: "loading", detail: "—" };
    const s: SourceStatus = sources[key];
    if (s.ok) return { state: "ok", detail: s.detail ?? "connected" };
    return { state: "offline", detail: s.detail ?? "—" };
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected sources</CardTitle>
        <Button size="sm" onClick={handleAddMcpServer}>
          Add MCP server
        </Button>
      </CardHeader>
      {(loadError || stubFallback) && (
        <div
          role="status"
          data-sources-banner
          className="border-b-2 border-border-soft bg-surface-2 px-4 py-1.5 font-mono text-[11px] text-ink"
        >
          {loadError ? (
            <span className="text-err">{loadError}</span>
          ) : (
            <>
              <span className="text-warn font-bold">DEGRADED:</span>{" "}
              <span>{stubFallback}</span>
            </>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-3">
        {SOURCE_DEFS.map((def) => {
          const { state, detail } = cellStateFor(def.key);
          return (
            <SourceCell
              key={def.key}
              cellKey={def.key}
              label={def.label}
              state={state}
              detail={detail}
            />
          );
        })}
      </div>
    </Card>
  );
}
