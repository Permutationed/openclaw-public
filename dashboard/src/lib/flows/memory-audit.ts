import { promises as fsp, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import os from "node:os";
import {
  type FlowResult,
  type FlowStep,
  type FlowNotify,
  nowIso,
  timeStep,
} from "@/lib/flows/_base";
import { sendTelegram } from "@/lib/channels/telegram";
import { appendJsonlLine } from "@/lib/file-lock";

const HISTORY_DIR = join(homedir(), ".openclaw", "memory-audit");
const HISTORY_FILE = join(HISTORY_DIR, "history.jsonl");
const HISTORY_MAX_LINES = 5000;

interface MemorySnapshot {
  ts: string;
  rssMB: number;
  heapUsedMB: number;
  heapTotalMB: number;
  externalMB: number;
  arrayBuffersMB: number;
  uptimeSec: number;
  sysUsedPct: number;
  load1: number;
  cpuPct: number;
  pid: number;
}

interface AuditFinding {
  level: "info" | "warn" | "error";
  message: string;
}

interface AuditData {
  snapshot: MemorySnapshot;
  findings: AuditFinding[];
  trend: {
    rssDeltaMB1h?: number;
    heapDeltaMB1h?: number;
    samples1h: number;
  };
}

function toMB(n: number): number {
  return Math.round((n / 1024 / 1024) * 10) / 10;
}

async function takeSnapshot(): Promise<MemorySnapshot> {
  const mem = process.memoryUsage();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const cpuStart = process.cpuUsage();
  const tStart = Date.now();
  // [D-17] Sleep instead of busy-spinning. The previous tight loop blocked
  // the event loop for ~50ms every 15 minutes — long enough to stutter SSE
  // long-poll consumers (Telegram approval polling, audit stream). awaiting
  // a setTimeout yields the loop while CPU usage is still measured against
  // the wall-clock window, so the cpuPct calculation below is unchanged.
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  const cpuDelta = process.cpuUsage(cpuStart);
  const elapsedUs = (Date.now() - tStart) * 1000;
  const cpuPct =
    elapsedUs > 0
      ? Math.round(((cpuDelta.user + cpuDelta.system) / elapsedUs) * 1000) / 10
      : 0;
  return {
    ts: nowIso(),
    rssMB: toMB(mem.rss),
    heapUsedMB: toMB(mem.heapUsed),
    heapTotalMB: toMB(mem.heapTotal),
    externalMB: toMB(mem.external),
    arrayBuffersMB: toMB(mem.arrayBuffers ?? 0),
    uptimeSec: Math.round(process.uptime()),
    sysUsedPct: Math.round((usedMem / totalMem) * 1000) / 10,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    cpuPct,
    pid: process.pid,
  };
}

async function loadRecentHistory(): Promise<MemorySnapshot[]> {
  try {
    if (!existsSync(HISTORY_FILE)) return [];
    const raw = await fsp.readFile(HISTORY_FILE, "utf8");
    const lines = raw.trim().split("\n").filter(Boolean);
    const out: MemorySnapshot[] = [];
    // Read backwards; we only need the last hour.
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const s = JSON.parse(lines[i]) as MemorySnapshot;
        if (new Date(s.ts).getTime() < cutoff) break;
        out.unshift(s);
      } catch {
        /* skip malformed */
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function appendSnapshot(snap: MemorySnapshot): Promise<void> {
  await appendJsonlLine(HISTORY_FILE, snap);
  // Cheap rotate: if file is over the cap, keep just the tail.
  try {
    const stat = await fsp.stat(HISTORY_FILE);
    if (stat.size > 8 * 1024 * 1024) {
      const raw = await fsp.readFile(HISTORY_FILE, "utf8");
      const lines = raw.trim().split("\n");
      const trimmed = lines.slice(-HISTORY_MAX_LINES);
      await fsp.writeFile(HISTORY_FILE, trimmed.join("\n") + "\n", "utf8");
    }
  } catch {
    /* non-fatal */
  }
}

function diagnose(
  current: MemorySnapshot,
  recent: MemorySnapshot[],
): { findings: AuditFinding[]; trend: AuditData["trend"] } {
  const findings: AuditFinding[] = [];

  const RSS_WARN_MB = Number(process.env.MEMORY_AUDIT_RSS_WARN_MB ?? "1024");
  const RSS_ERROR_MB = Number(process.env.MEMORY_AUDIT_RSS_ERROR_MB ?? "2048");
  const HEAP_WARN_PCT = 80;
  const HEAP_ERROR_PCT = 95;
  const SYS_WARN_PCT = 85;
  const SYS_ERROR_PCT = 95;

  if (current.rssMB > RSS_ERROR_MB) {
    findings.push({
      level: "error",
      message: `dashboard RSS ${current.rssMB}MB exceeds error threshold ${RSS_ERROR_MB}MB — restart recommended (launchctl kickstart -k gui/501/ai.openclaw.dashboard)`,
    });
  } else if (current.rssMB > RSS_WARN_MB) {
    findings.push({
      level: "warn",
      message: `dashboard RSS ${current.rssMB}MB exceeds warn threshold ${RSS_WARN_MB}MB`,
    });
  }

  const heapPct =
    current.heapTotalMB > 0
      ? (current.heapUsedMB / current.heapTotalMB) * 100
      : 0;
  if (heapPct > HEAP_ERROR_PCT) {
    findings.push({
      level: "error",
      message: `heap ${heapPct.toFixed(0)}% used (${current.heapUsedMB}/${current.heapTotalMB}MB) — V8 may be on the verge of OOM`,
    });
  } else if (heapPct > HEAP_WARN_PCT) {
    findings.push({
      level: "warn",
      message: `heap ${heapPct.toFixed(0)}% used`,
    });
  }

  if (current.sysUsedPct > SYS_ERROR_PCT) {
    findings.push({
      level: "error",
      message: `system memory ${current.sysUsedPct}% used — Mac is paging`,
    });
  } else if (current.sysUsedPct > SYS_WARN_PCT) {
    findings.push({
      level: "warn",
      message: `system memory ${current.sysUsedPct}% used`,
    });
  }

  const trend: AuditData["trend"] = { samples1h: recent.length };
  if (recent.length >= 4) {
    const oldest = recent[0];
    trend.rssDeltaMB1h =
      Math.round((current.rssMB - oldest.rssMB) * 10) / 10;
    trend.heapDeltaMB1h =
      Math.round((current.heapUsedMB - oldest.heapUsedMB) * 10) / 10;
    if ((trend.rssDeltaMB1h ?? 0) > 200) {
      findings.push({
        level: "warn",
        message: `RSS grew ${trend.rssDeltaMB1h}MB in last hour — possible leak`,
      });
    }
  }

  if (findings.length === 0) {
    findings.push({ level: "info", message: "all metrics within normal range" });
  }
  return { findings, trend };
}

export async function memoryAudit(args: {
  notify?: FlowNotify;
} = {}): Promise<FlowResult<AuditData>> {
  const startedAt = nowIso();
  const startMs = Date.now();
  const steps: FlowStep[] = [];

  const snapshot = await takeSnapshot();
  steps.push({
    label: "snapshot",
    ok: true,
    ms: 0,
    detail: `rss ${snapshot.rssMB}MB heap ${snapshot.heapUsedMB}/${snapshot.heapTotalMB}MB sys ${snapshot.sysUsedPct}%`,
  });

  const recent = await loadRecentHistory();
  const { findings, trend } = diagnose(snapshot, recent);

  await timeStep(steps, "persist-snapshot", async () => {
    await appendSnapshot(snapshot);
    return { ok: true, detail: `appended to ${HISTORY_FILE}` };
  });

  const errors = findings.filter((f) => f.level === "error");
  const warnings = findings.filter((f) => f.level === "warn");

  if ((errors.length || warnings.length) && args.notify?.channel === "telegram") {
    await timeStep(steps, "notify", async () => {
      const lines: string[] = [];
      lines.push(
        `⚠️ OpenClaw memory audit — ${errors.length} errors, ${warnings.length} warnings`,
      );
      for (const f of [...errors, ...warnings]) lines.push(`• ${f.message}`);
      lines.push(
        `\nrss=${snapshot.rssMB}MB heap=${snapshot.heapUsedMB}/${snapshot.heapTotalMB}MB sys=${snapshot.sysUsedPct}% load1=${snapshot.load1}`,
      );
      const r = await sendTelegram({
        chatId: args.notify!.recipient,
        text: lines.join("\n"),
      });
      return { ok: r.ok, detail: r.ok ? "sent" : undefined, error: r.error };
    });
  }

  const finishedAt = nowIso();
  return {
    ok: errors.length === 0,
    startedAt,
    finishedAt,
    durationMs: Date.now() - startMs,
    steps,
    data: { snapshot, findings, trend },
  };
}
