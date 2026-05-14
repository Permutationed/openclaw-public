import { execFileSync } from "node:child_process";
import { statfsSync } from "node:fs";
import os from "node:os";
import { PageHeader } from "@/components/shell/PageHeader";
import { SysRow, type SysStat } from "@/components/home/SysRow";
import { KpiRowClickable } from "@/components/home/KpiRowClickable";
import { CommandBar } from "@/components/home/CommandBar";
import { HistoryPanel } from "@/components/home/HistoryPanel";
import { ensureBooted } from "@/server/boot";
import { startOfLocalDayMs } from "@/lib/dashboard/live-data";
import { buildClickableKpis } from "@/lib/dashboard/kpi-builders";
import { codeShipped } from "@/lib/dashboard/code-shipped";
import { costStats } from "@/lib/dashboard/cost-stats";
import { emailStats } from "@/lib/dashboard/email-stats";
import { linkedinStats } from "@/lib/dashboard/linkedin-stats";
import { loadHistory } from "@/lib/dashboard/history-feed";

export const dynamic = "force-dynamic";

// E2-6: cache sysstats for ~5s so concurrent requests / rapid reloads of /
// don't pile up `execFileSync('/usr/bin/vm_stat')` and `statfsSync` calls.
// The page is force-dynamic so without caching every navigation re-spawns
// vm_stat with a 1.5s timeout, blocking render.
let sysStatsCache: { value: SysStat[]; expiresAt: number } | null = null;
const SYS_STATS_TTL_MS = 5_000;
const E2E_STABLE_FIXTURES = process.env.OPENCLAW_E2E_STABLE_FIXTURES === "1";

const E2E_HISTORY: ReturnType<typeof loadHistory> = [
  {
    ts: Date.parse("2026-05-05T17:15:00.000Z"),
    tag: "CODEX",
    text: "fix(e2e): stabilize dashboard shipping gates",
  },
  {
    ts: Date.parse("2026-05-05T17:10:00.000Z"),
    tag: "CONDUCT",
    text: "**conductor** approval approved: run shipping verification",
  },
  {
    ts: Date.parse("2026-05-05T17:05:00.000Z"),
    tag: "EMAIL",
    text: "Email to **founder@example.com**: Re: OpenClaw ship plan",
  },
  {
    ts: Date.parse("2026-05-05T17:00:00.000Z"),
    tag: "LINKEDIN",
    text: "LinkedIn **prospect**: invite sent",
  },
];

const E2E_KPI_INPUT = {
  cost: {
    last24h: { usd: 0, count: 0 },
    last7d: { usd: 0, count: 0 },
    last30d: { usd: 0, count: 0 },
    total: { usd: 0, count: 0 },
  },
  email: { toReply: 0, sent24h: 0, sentTotal: 0, hitRatePct: 0 },
  linkedin: { toHandle: 0, pending: 0, sent24h: 0, acceptRatePct: 0 },
  code: {
    locAdded: 12_345,
    locDeleted: 678,
    commits24h: 8,
    prsMerged7d: 3,
    streakDays: 5,
  },
};

const E2E_SYS_STATS: SysStat[] = [
  { label: "Memory pressure", value: 77 },
  { label: "Load avg (1m)", value: 49 },
  { label: "Disk used", value: 95 },
];

function buildSysStats(): SysStat[] {
  const now = Date.now();
  if (sysStatsCache && sysStatsCache.expiresAt > now) {
    return sysStatsCache.value;
  }
  const value: SysStat[] = [
    { label: "Memory pressure", value: memoryPressurePct() },
    // E2-8: clarify metric name — this is load avg / cores, not CPU %.
    { label: "Load avg (1m)", value: cpuLoadPct() },
    { label: "Disk used", value: diskUsedPct() },
  ];
  sysStatsCache = { value, expiresAt: now + SYS_STATS_TTL_MS };
  return value;
}

function memoryPressurePct(): number {
  const totalMemBytes = os.totalmem();
  if (totalMemBytes <= 0) return 0;
  if (process.platform !== "darwin") {
    return clampPct(((totalMemBytes - os.freemem()) / totalMemBytes) * 100);
  }
  try {
    const out = execFileSync("/usr/bin/vm_stat", [], {
      encoding: "utf8",
      timeout: 1500,
    });
    const pageSize = Number(out.match(/page size of (\d+) bytes/)?.[1] ?? 4096);
    const stat = (label: string): number => {
      const match = out.match(new RegExp(`^${label}:\\s+(\\d+)`, "m"));
      return match ? Number(match[1]) : 0;
    };
    const availablePages =
      stat("Pages free") +
      stat("Pages inactive") +
      stat("Pages speculative") +
      stat("Pages purgeable");
    const availableBytes = availablePages * pageSize;
    return clampPct((1 - availableBytes / totalMemBytes) * 100);
  } catch {
    return clampPct(((totalMemBytes - os.freemem()) / totalMemBytes) * 100);
  }
}

function cpuLoadPct(): number {
  const cpuCount = Math.max(1, os.cpus().length);
  return clampPct((os.loadavg()[0] / cpuCount) * 100);
}

// E2-7: return null when statfs fails so the UI can render "—" instead of
// confidently displaying 0% (which is indistinguishable from a healthy "no
// usage" reading).
function diskUsedPct(): number | null {
  try {
    const fs = statfsSync(os.homedir());
    const total = Number(fs.blocks) * Number(fs.bsize);
    const available = Number(fs.bavail) * Number(fs.bsize);
    if (!Number.isFinite(total) || total <= 0) return null;
    return clampPct((1 - available / total) * 100);
  } catch {
    return null;
  }
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export default async function HomePage() {
  await ensureBooted();
  const kpis = buildClickableKpis({
    cost: E2E_STABLE_FIXTURES ? E2E_KPI_INPUT.cost : costStats(),
    email: E2E_STABLE_FIXTURES ? E2E_KPI_INPUT.email : emailStats(),
    linkedin: E2E_STABLE_FIXTURES ? E2E_KPI_INPUT.linkedin : linkedinStats(),
    code: E2E_STABLE_FIXTURES ? E2E_KPI_INPUT.code : codeShipped(),
  });
  const history = E2E_STABLE_FIXTURES ? E2E_HISTORY : loadHistory(25);
  const sysStats = E2E_STABLE_FIXTURES ? E2E_SYS_STATS : buildSysStats();
  const today = E2E_STABLE_FIXTURES
    ? "2026-05-05"
    : new Date(startOfLocalDayMs()).toISOString().slice(0, 10);

  return (
    <div className="bg-surface-2 min-h-full">
      <div className="px-7 pt-8 pb-6">
        <PageHeader
          eyebrow={today}
          title="Operator Console."
          subtitle="Live local state. Click a card to open its workspace. Ask Claw anything below."
        />
      </div>
      <KpiRowClickable kpis={kpis} />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 px-7 pb-6">
        <CommandBar />
        <HistoryPanel events={history} />
      </div>
      <SysRow stats={sysStats} />
    </div>
  );
}
