"use client";
import * as React from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
} from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";

interface RunSummary {
  ts: string;
  passed?: number;
  failed?: number;
  escalated?: string[];
  fixes?: Array<{ id: string; prUrl?: string; ok: boolean }>;
}

interface Payload {
  runs: RunSummary[];
  cutoff: { ts?: string; passed?: number; failed?: number } | null;
}

export function SelfCheckCard() {
  const [data, setData] = React.useState<Payload | null>(null);
  const [busy, setBusy] = React.useState(false);
  // E1-30: surface success / failure feedback so a click on "run now" isn't silent.
  const [toast, setToast] = React.useState<
    { kind: "ok" | "err"; msg: string } | null
  >(null);

  const refresh = React.useCallback(async () => {
    const r = await fetch("/api/flows/self-check-history", { cache: "no-store" });
    if (r.ok) setData((await r.json()) as Payload);
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const runNow = React.useCallback(async () => {
    setBusy(true);
    setToast(null);
    try {
      const r = await fetch("/api/flows/self_check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoFix: false }),
      });
      if (r.ok) {
        setToast({ kind: "ok", msg: "Self-check started" });
      } else {
        let msg = `self-check http ${r.status}`;
        try {
          const j = await r.json();
          if (j?.error) msg = String(j.error);
        } catch {
          /* ignore */
        }
        setToast({ kind: "err", msg });
      }
    } catch (e) {
      setToast({ kind: "err", msg: String((e as Error)?.message ?? e) });
    } finally {
      setBusy(false);
      await refresh();
    }
  }, [refresh]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Self-check</CardTitle>
        <div className="flex items-center gap-2">
          {data?.cutoff?.ts ? (
            <Pill variant="default" className="text-[10px]">
              last {new Date(data.cutoff.ts).toLocaleString()}
            </Pill>
          ) : (
            <Pill variant="warn" className="text-[10px]">
              no runs yet
            </Pill>
          )}
          <Button size="sm" disabled={busy} onClick={runNow}>
            run now (no auto-fix)
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {toast && (
          <div
            className={
              toast.kind === "err"
                ? "mb-2 text-xs text-red-400"
                : "mb-2 text-xs text-emerald-400"
            }
          >
            {toast.msg}
          </div>
        )}
        {!data?.runs.length ? (
          <p className="text-xs text-zinc-500">
            Self-check runs nightly at 3am once installed in Automations. Use
            “run now” for a one-off dry-run.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {data.runs.map((r, idx) => (
              <li
                /* E1-31: composite key avoids duplicate-key warning when two runs share a timestamp. */
                key={`${r.ts}-${idx}`}
                className="flex items-center justify-between gap-3 text-xs font-mono"
              >
                <span className="text-zinc-400">
                  {new Date(r.ts).toLocaleString()}
                </span>
                <span className="text-zinc-200">
                  ✅ {r.passed ?? 0} ❌ {r.failed ?? 0}
                  {r.escalated?.length ? ` ⚠️ ${r.escalated.length}` : ""}
                </span>
                <span className="text-emerald-400 truncate">
                  {(r.fixes ?? [])
                    .filter((f) => f.prUrl)
                    .slice(0, 2)
                    .map((f) => f.prUrl)
                    .join(", ")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
