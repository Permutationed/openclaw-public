"use client";

import * as React from "react";
import { Card, CardHeader, CardTitle, CardContent, Button, Textarea, Input } from "@/components/ui/primitives";
import { ResultsTable } from "./components/ResultsTable";
import { CostMeter } from "./components/CostMeter";
import { ShardStrip } from "./components/ShardStrip";
import { useOrigamiStream, type StreamState } from "./hooks/useOrigamiStream";
import type { Run } from "@/lib/origami/types";

const SAMPLE_PROMPT =
  "VPs of Biostatistics, Heads of Statistical Programming, and Chief Medical Officers at US clinical-stage biotech companies (under 500 employees) who mention AI, ML, or NLP on their LinkedIn or in published papers.";

export function OrigamiPageClient() {
  const [prompt, setPrompt] = React.useState<string>(SAMPLE_PROMPT);
  const [targetCount, setTargetCount] = React.useState<number>(50);
  const [shardCount, setShardCount] = React.useState<number>(5);
  const [showQuarantined, setShowQuarantined] = React.useState<boolean>(false);

  const stream = useOrigamiStream();
  const [runListRefreshKey, setRunListRefreshKey] = React.useState(0);

  React.useEffect(() => {
    if (stream.state.status === "done") {
      setRunListRefreshKey((k) => k + 1);
    }
  }, [stream.state.status]);

  const start = () => {
    if (stream.state.status === "running") return;
    stream.start({ prompt, targetCount, shardCount });
  };

  const verifiedCount = countWhere(stream.state.people, (p) => p.verified);
  const quarantinedCount = stream.state.people.length - verifiedCount;

  return (
    <div className="flex h-full flex-col gap-4 p-6">
      <Card>
        <CardHeader>
          <CardTitle>Origami — Find leads from one prompt</CardTitle>
          <div
            className="flex items-center gap-2 font-mono text-xs"
            role="status"
            aria-live="polite"
          >
            <StatusPill status={stream.state.status} />
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe your ideal customer in plain English…"
            className="min-h-[100px]"
            disabled={stream.state.status === "running"}
          />
          <div className="flex flex-wrap items-end gap-3 font-mono text-xs">
            <label className="flex flex-col gap-1">
              <span className="uppercase tracking-wider text-ink-mute">Target leads</span>
              <Input
                type="number"
                min={1}
                max={5000}
                value={targetCount}
                className="w-24"
                onChange={(e) => setTargetCount(clamp(Number(e.target.value), 1, 5000))}
                disabled={stream.state.status === "running"}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="uppercase tracking-wider text-ink-mute">Shards</span>
              <Input
                type="number"
                min={1}
                max={50}
                value={shardCount}
                className="w-20"
                onChange={(e) => setShardCount(clamp(Number(e.target.value), 1, 50))}
                disabled={stream.state.status === "running"}
              />
            </label>
            <Button variant="primary" size="md" onClick={start} disabled={!prompt.trim() || stream.state.status === "running"}>
              {stream.state.status === "running" ? "Running…" : "Run"}
            </Button>
            {stream.state.runId ? (
              <a
                href={`/api/origami/runs/${stream.state.runId}/export${showQuarantined ? "?quarantined=1" : ""}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-xs uppercase tracking-wider underline"
              >
                Export CSV
              </a>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <ShardStrip shards={stream.state.shards} />

      <CostMeter totalUsd={stream.state.totalCostUsd} costEvents={stream.state.costEvents} />

      <RecentRunsPanel refreshKey={runListRefreshKey} />

      <Card className="flex-1 min-h-0 flex flex-col">
        <CardHeader>
          <CardTitle>
            Results — {verifiedCount} verified · {quarantinedCount} quarantined
          </CardTitle>
          <label className="flex items-center gap-2 font-mono text-xs uppercase tracking-wider">
            <input
              type="checkbox"
              checked={showQuarantined}
              onChange={(e) => setShowQuarantined(e.target.checked)}
            />
            Show quarantined
          </label>
        </CardHeader>
        <CardContent className="flex-1 min-h-0 overflow-hidden p-0">
          <ResultsTable state={stream.state} showQuarantined={showQuarantined} />
        </CardContent>
      </Card>

      {stream.state.errors.length ? (
        <Card role="alert">
          <CardHeader>
            <CardTitle className="text-err">Errors ({stream.state.errors.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="font-mono text-xs space-y-1 max-h-32 overflow-y-auto">
              {stream.state.errors.slice(-10).map((e, i) => (
                <li key={i} className="text-ink-mute">{e}</li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function RecentRunsPanel({ refreshKey }: { refreshKey: number }) {
  const [runs, setRuns] = React.useState<Run[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<{
    run: Run;
    people: unknown[];
    companies: unknown[];
    costs: unknown[];
  } | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/api/origami/runs", { cache: "no-store" });
        const body = (await res.json()) as { runs?: Run[]; error?: string };
        if (!res.ok) throw new Error(body.error ?? `status ${res.status}`);
        if (alive) {
          setRuns(body.runs ?? []);
          setError(null);
        }
      } catch (err) {
        if (alive) setError((err as Error).message ?? String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  async function showDetails(id: string) {
    setSelectedId(id);
    setDetail(null);
    setError(null);
    try {
      const res = await fetch(`/api/origami/runs/${encodeURIComponent(id)}`, { cache: "no-store" });
      const body = (await res.json()) as {
        run?: Run;
        people?: unknown[];
        companies?: unknown[];
        costs?: unknown[];
        error?: string;
      };
      if (!res.ok || !body.run) throw new Error(body.error ?? `status ${res.status}`);
      setDetail({
        run: body.run,
        people: body.people ?? [],
        companies: body.companies ?? [],
        costs: body.costs ?? [],
      });
    } catch (err) {
      setError((err as Error).message ?? String(err));
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Recent runs</CardTitle>
        <span className="font-mono text-xs text-ink-mute">{runs.length} saved</span>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <div className="font-mono text-xs text-err">{error}</div> : null}
        {runs.length === 0 ? (
          <div className="font-mono text-xs text-ink-mute">No saved Origami runs yet.</div>
        ) : (
          <div className="overflow-x-auto border-2 border-ink">
            <table className="w-full font-mono text-xs">
              <thead className="bg-surface-2">
                <tr>
                  <th className="px-3 py-2 text-left uppercase tracking-wider">Status</th>
                  <th className="px-3 py-2 text-left uppercase tracking-wider">Prompt</th>
                  <th className="px-3 py-2 text-right uppercase tracking-wider">Cost</th>
                  <th className="px-3 py-2 text-right uppercase tracking-wider">Action</th>
                </tr>
              </thead>
              <tbody>
                {runs.slice(0, 8).map((run) => (
                  <tr key={run.id} className="border-t border-ink/10">
                    <td className="px-3 py-2 uppercase">{run.status}</td>
                    <td className="px-3 py-2 max-w-[40rem] truncate" title={run.prompt}>{run.prompt}</td>
                    <td className="px-3 py-2 text-right tabular-nums">${run.totalCostUsd.toFixed(4)}</td>
                    <td className="px-3 py-2 text-right">
                      <Button size="sm" variant="ghost" onClick={() => void showDetails(run.id)}>
                        Details
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {selectedId ? (
          <div className="border-2 border-ink bg-surface-2 p-3 font-mono text-xs">
            {detail ? (
              <div>
                <div className="font-bold uppercase">Run details</div>
                <div className="mt-1">id {detail.run.id}</div>
                <div>status {detail.run.status} · people {detail.people.length} · companies {detail.companies.length} · cost events {detail.costs.length}</div>
              </div>
            ) : (
              <div>Loading run {selectedId}...</div>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function StatusPill({ status }: { status: StreamState["status"] }) {
  const map: Record<StreamState["status"], { text: string; cls: string }> = {
    idle: { text: "Idle", cls: "text-ink-mute" },
    running: { text: "Running", cls: "text-accent" },
    done: { text: "Done", cls: "text-ok" },
    error: { text: "Error", cls: "text-err" },
  };
  const { text, cls } = map[status];
  return <span className={`uppercase ${cls}`}>{text}</span>;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function countWhere<T>(arr: T[], pred: (x: T) => boolean): number {
  let n = 0;
  for (const x of arr) if (pred(x)) n++;
  return n;
}
