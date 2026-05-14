export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import os from "node:os";
import v8 from "node:v8";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { requireRouteAuth } from "@/lib/route-auth";

const execFileP = promisify(execFile);

export interface SystemSnapshot {
  process: {
    rssMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
    heapLimitMB: number;
    externalMB: number;
    arrayBuffersMB: number;
    uptimeSec: number;
    pid: number;
  };
  os: {
    totalMemMB: number;
    freeMemMB: number;
    usedMemMB: number;
    usedPct: number;
    /** Real available memory (free + inactive + speculative + purgeable, parsed from vm_stat). Darwin-only; null elsewhere. */
    availableMB: number | null;
    /** Memory pressure as 1 - (available / total). Darwin-only; null elsewhere. */
    pressurePct: number | null;
    loadAvg: [number, number, number];
    cpuCount: number;
    platform: string;
    release: string;
  };
  cpu: {
    /** % of one CPU since process start (rough; based on cumulative cpuUsage). */
    processPct: number;
  };
}

let lastSampleAt = Date.now();
let lastCpu = process.cpuUsage();

function snapshotProcessCpuPct(): number {
  const now = Date.now();
  const elapsedUs = (now - lastSampleAt) * 1000;
  const usage = process.cpuUsage(lastCpu);
  lastSampleAt = now;
  lastCpu = process.cpuUsage();
  const consumedUs = usage.user + usage.system;
  if (elapsedUs <= 0) return 0;
  return Math.round((consumedUs / elapsedUs) * 1000) / 10;
}

function toMB(n: number): number {
  return Math.round((n / 1024 / 1024) * 10) / 10;
}

type VmStatSample = {
  availableMB: number | null;
  pressurePct: number | null;
};

const VM_STAT_TTL_MS = 5_000;
let vmStatCache: { at: number; sample: VmStatSample } | null = null;
// Singleflight: when the cache is cold and a spawn is already in flight,
// every concurrent caller awaits the SAME promise instead of fanning out
// into N parallel vm_stat processes. Without this, 50 dashboard pollers
// arriving in the same 5s TTL window spawn 50 children — defeating the
// whole point of the cache. BUG_AUDIT #055.
let vmStatInflight: Promise<VmStatSample> | null = null;

async function readVmStat(totalMemBytes: number): Promise<VmStatSample> {
  if (process.platform !== "darwin") {
    return { availableMB: null, pressurePct: null };
  }
  const now = Date.now();
  if (vmStatCache && now - vmStatCache.at < VM_STAT_TTL_MS) {
    return vmStatCache.sample;
  }
  if (vmStatInflight) return vmStatInflight;
  vmStatInflight = (async () => {
    try {
      const { stdout } = await execFileP("/usr/bin/vm_stat", [], {
        encoding: "utf8",
        timeout: 1_500,
      });
      const out = String(stdout);
      // Parse "page size of N bytes" + free / inactive / speculative / purgeable counters
      const pageSizeMatch = out.match(/page size of (\d+) bytes/);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
      const stat = (label: string): number => {
        const re = new RegExp(`^${label}:\\s+(\\d+)`, "m");
        const m = out.match(re);
        return m ? Number(m[1]) : 0;
      };
      const freePages = stat("Pages free");
      const inactivePages = stat("Pages inactive");
      const speculativePages = stat("Pages speculative");
      const purgeablePages = stat("Pages purgeable");
      const availableBytes =
        (freePages + inactivePages + speculativePages + purgeablePages) *
        pageSize;
      const sample: VmStatSample = {
        availableMB: toMB(availableBytes),
        pressurePct:
          totalMemBytes > 0
            ? Math.round((1 - availableBytes / totalMemBytes) * 1000) / 10
            : null,
      };
      vmStatCache = { at: Date.now(), sample };
      return sample;
    } catch {
      const sample: VmStatSample = { availableMB: null, pressurePct: null };
      vmStatCache = { at: Date.now(), sample };
      return sample;
    } finally {
      vmStatInflight = null;
    }
  })();
  return vmStatInflight;
}

/**
 * Test-only hook. Clears the vm_stat result cache AND the in-flight
 * singleflight promise so a fresh GET inside the same process spawns
 * (or mocks) a new read instead of returning a TTL'd snapshot. NOT
 * referenced by production code — exported so the bun:test suite can
 * exercise cold-cache behavior deterministically.
 */
export function __resetSysCacheForTest(): void {
  vmStatCache = null;
  vmStatInflight = null;
}

export async function GET(req: Request) {
  // process/memory diagnostics leaked PID/uptime/loadavg without auth.
  const guard = requireRouteAuth(req);
  if (!guard.ok) return guard.response;
  const mem = process.memoryUsage();
  const heapStats = v8.getHeapStatistics();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const vm = await readVmStat(totalMem);
  const snap: SystemSnapshot = {
    process: {
      rssMB: toMB(mem.rss),
      heapUsedMB: toMB(mem.heapUsed),
      heapTotalMB: toMB(mem.heapTotal),
      heapLimitMB: toMB(heapStats.heap_size_limit),
      externalMB: toMB(mem.external),
      arrayBuffersMB: toMB(mem.arrayBuffers ?? 0),
      uptimeSec: Math.round(process.uptime()),
      pid: process.pid,
    },
    os: {
      totalMemMB: toMB(totalMem),
      freeMemMB: toMB(freeMem),
      usedMemMB: toMB(usedMem),
      usedPct: Math.round((usedMem / totalMem) * 1000) / 10,
      availableMB: vm.availableMB,
      pressurePct: vm.pressurePct,
      loadAvg: os.loadavg() as [number, number, number],
      cpuCount: os.cpus().length,
      platform: os.platform(),
      release: os.release(),
    },
    cpu: {
      processPct: snapshotProcessCpuPct(),
    },
  };
  return Response.json(snap);
}
