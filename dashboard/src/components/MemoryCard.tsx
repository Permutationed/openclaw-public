"use client";

import * as React from "react";
import { MemoryStick, Cpu, HardDrive } from "lucide-react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

interface SystemSnapshot {
  process: {
    rssMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
    heapLimitMB?: number;
    externalMB: number;
    uptimeSec: number;
    pid: number;
  };
  os: {
    totalMemMB: number;
    usedMemMB: number;
    usedPct: number;
    availableMB?: number | null;
    pressurePct?: number | null;
    loadAvg: [number, number, number];
    cpuCount: number;
  };
  cpu: { processPct: number };
}

const POLL_MS = 4000;

function fmtMB(n: number): string {
  if (n >= 1024) return `${(n / 1024).toFixed(2)} GB`;
  return `${n.toFixed(1)} MB`;
}

function fmtUptime(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}

function Bar({
  pct,
  tone = "emerald",
}: {
  pct: number;
  tone?: "emerald" | "amber" | "red";
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const color =
    tone === "red"
      ? "bg-red-500"
      : tone === "amber"
        ? "bg-amber-500"
        : "bg-emerald-500";
  return (
    <div className="h-1.5 w-full rounded bg-zinc-800 overflow-hidden">
      <div
        className={cn("h-full transition-all", color)}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

function toneFor(pct: number): "emerald" | "amber" | "red" {
  if (pct >= 90) return "red";
  if (pct >= 70) return "amber";
  return "emerald";
}

export function MemoryCard() {
  const [snap, setSnap] = React.useState<SystemSnapshot | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  useAbortablePoll<SystemSnapshot>({
    fetcher: async (signal) => {
      const r = await fetch("/api/system", { cache: "no-store", signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()) as SystemSnapshot;
    },
    intervalMs: POLL_MS,
    onSuccess: (j) => {
      setSnap(j);
      setError(null);
    },
    onError: (err) => setError(err.message),
  });

  if (!snap && !error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-zinc-400 text-xs uppercase tracking-wider">
            Memory & CPU
          </CardTitle>
          <span className="text-zinc-500">
            <MemoryStick className="h-4 w-4" />
          </span>
        </CardHeader>
        <CardContent>
          <div className="text-sm text-zinc-500">loading…</div>
        </CardContent>
      </Card>
    );
  }

  if (error || !snap) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-zinc-400 text-xs uppercase tracking-wider">
            Memory & CPU
          </CardTitle>
          <span className="text-red-400">
            <MemoryStick className="h-4 w-4" />
          </span>
        </CardHeader>
        <CardContent>
          <div className="text-sm text-red-400">err: {error}</div>
        </CardContent>
      </Card>
    );
  }

  const heapLimitMB = typeof snap.process.heapLimitMB === "number" && Number.isFinite(snap.process.heapLimitMB)
    ? snap.process.heapLimitMB
    : 0;
  const heapDenomMB = heapLimitMB > 0 ? heapLimitMB : snap.process.heapTotalMB;
  const heapPct =
    heapDenomMB > 0 ? (snap.process.heapUsedMB / heapDenomMB) * 100 : 0;
  const pressurePct = snap.os.pressurePct;
  const sysPct =
    typeof pressurePct === "number" && Number.isFinite(pressurePct)
      ? pressurePct
      : snap.os.usedPct;
  const load1 = snap.os.loadAvg[0];
  const loadPct = (load1 / snap.os.cpuCount) * 100;

  return (
    <Card className="md:col-span-2 lg:col-span-2">
      <CardHeader>
        <CardTitle className="text-zinc-400 text-xs uppercase tracking-wider">
          Memory & CPU
        </CardTitle>
        <span className="text-zinc-500">
          <MemoryStick className="h-4 w-4" />
        </span>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          <div>
            <div className="flex items-baseline justify-between text-xs text-zinc-400">
              <span className="flex items-center gap-1.5">
                <MemoryStick className="h-3 w-3" />
                Dashboard heap
              </span>
              <span className="font-mono text-zinc-300">
                {fmtMB(snap.process.heapUsedMB)} / {fmtMB(heapDenomMB)}
              </span>
            </div>
            <Bar pct={heapPct} tone={toneFor(heapPct)} />
            <div className="mt-1 flex justify-between text-[10px] text-zinc-500 font-mono">
              <span>RSS {fmtMB(snap.process.rssMB)}</span>
              <span>ext {fmtMB(snap.process.externalMB)}</span>
              <span>uptime {fmtUptime(snap.process.uptimeSec)}</span>
              <span>pid {snap.process.pid}</span>
            </div>
          </div>
          <div>
            <div className="flex items-baseline justify-between text-xs text-zinc-400">
              <span className="flex items-center gap-1.5">
                <HardDrive className="h-3 w-3" />
                System memory
              </span>
              <span className="font-mono text-zinc-300">
                {fmtMB(snap.os.usedMemMB)} / {fmtMB(snap.os.totalMemMB)} ({sysPct.toFixed(1)}%
                {typeof pressurePct === "number" &&
                Number.isFinite(pressurePct)
                  ? " pressure"
                  : ""}
                )
              </span>
            </div>
            <Bar pct={sysPct} tone={toneFor(sysPct)} />
          </div>
          <div>
            <div className="flex items-baseline justify-between text-xs text-zinc-400">
              <span className="flex items-center gap-1.5">
                <Cpu className="h-3 w-3" />
                Load avg / CPU
              </span>
              <span className="font-mono text-zinc-300">
                {load1.toFixed(2)} / {snap.os.cpuCount} cores · proc{" "}
                {snap.cpu.processPct.toFixed(1)}%
              </span>
            </div>
            <Bar pct={loadPct} tone={toneFor(loadPct)} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
