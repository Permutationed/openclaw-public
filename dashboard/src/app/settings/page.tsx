/**
 * /settings — brutalist settings shell.
 *
 * Server component: loads ~/.openclaw/openclaw.json + live health + gbrain
 * stats, then hands off to <SettingsClient> which renders the 10-tab nav and
 * group content client-side.
 */
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { hostname } from "node:os";
import { Suspense } from "react";
import { PageHeader } from "@/components/shell/PageHeader";
import { SettingsClient, type SettingsServerData } from "@/components/settings/SettingsClient";
import { PermissionToggle } from "@/components/PermissionToggle";
import { env } from "@/lib/env";
import {
  readDeployStatus,
  readLaunchctlState,
  readLogTail,
} from "@/lib/auto-deploy";
import { spawnGbrain, parseStats, parseDoctor } from "@/lib/gbrain";
import { readHuddleClickSettings } from "@/lib/huddle-click-settings";
import {
  fmtRelative,
  listEmailAudits,
  loadAutomationSnapshots,
  loadLinkedInSnapshot,
  loadXChannelState,
} from "@/lib/dashboard/live-data";
import { readVoiceState } from "@/lib/voice/state";

export const dynamic = "force-dynamic";

const execAsync = promisify(exec);
const suppressProbeWarnings = process.env.OPENCLAW_SUPPRESS_PROBE_WARNINGS === "1";

type Provider = {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  models?: Array<{ id?: string; name?: string }>;
};

type OpenClawConfig = {
  agents?: { defaults?: { skills?: string[] } };
  models?: { providers?: Record<string, Provider> };
  gateway?: { bind?: string; auth?: { mode?: string; token?: string } };
  plugins?: { entries?: Record<string, { enabled?: boolean }> };
  channels?: {
    telegram?: { enabled?: boolean; botToken?: string };
  };
};

async function loadConfig(): Promise<OpenClawConfig | { __error: string }> {
  try {
    const path = join(env.OPENCLAW_DIR, "openclaw.json");
    const raw = await fs.readFile(path, "utf-8");
    return JSON.parse(raw) as OpenClawConfig;
  } catch (e) {
    return { __error: (e as Error).message };
  }
}

async function loadHealth(): Promise<{
  ok?: boolean;
  gateway?: string;
  mem0?: string;
  telegram?: { enabled?: boolean; botUsername?: string };
} | null> {
  // E2-11: AbortController + 2s timeout so a self-fetch deadlock or busy
  // dashboard process can't hang the settings render indefinitely.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const url = `http://127.0.0.1:${env.PORT}/api/health`;
    const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    if (!res.ok) return null;
    return (await res.json()) as {
      ok?: boolean;
      gateway?: string;
      mem0?: string;
      telegram?: { enabled?: boolean; botUsername?: string };
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadGbrain() {
  // E2-13: settle each spawn independently so a single subprocess failure
  // doesn't blank both stats AND doctor — operators investigating a broken
  // graph DB need to know which call failed.
  const [statsResult, doctorResult] = await Promise.allSettled([
    spawnGbrain(["stats"], { timeoutMs: 4_000 }),
    spawnGbrain(["doctor", "--json", "--fast"], { timeoutMs: 4_000 }),
  ]);
  let stats: ReturnType<typeof parseStats> | null = null;
  let statsErr: string | null = null;
  if (statsResult.status === "fulfilled") {
    if (statsResult.value.code === 0) {
      try {
        stats = parseStats(statsResult.value.stdout);
      } catch (e) {
        statsErr = (e as Error)?.message ?? "parse error";
      }
    } else {
      statsErr = `gbrain stats exited ${statsResult.value.code}`;
    }
  } else {
    statsErr = (statsResult.reason as Error)?.message ?? "spawn rejected";
  }
  let doctorParsed: ReturnType<typeof parseDoctor> = {
    status: "error",
    healthScore: 0,
    checks: [],
  };
  let doctorErr: string | null = null;
  if (doctorResult.status === "fulfilled") {
    try {
      doctorParsed = parseDoctor(doctorResult.value.stdout);
    } catch (e) {
      doctorErr = (e as Error)?.message ?? "parse error";
    }
  } else {
    doctorErr = (doctorResult.reason as Error)?.message ?? "spawn rejected";
  }
  if (statsErr && !suppressProbeWarnings) {
    console.warn(`[settings/loadGbrain] stats failed: ${statsErr}`);
  }
  if (doctorErr && !suppressProbeWarnings) {
    console.warn(`[settings/loadGbrain] doctor failed: ${doctorErr}`);
  }
  return {
    pages: stats?.pages ?? null,
    chunks: stats?.chunks ?? null,
    embedded: stats?.embedded ?? null,
    status: doctorParsed.status,
    score: doctorParsed.healthScore,
  };
}

async function loadLaunchctl(): Promise<string> {
  // E2-12: run launchctl directly (not piped through grep) so an exit code
  // of 1 unambiguously means launchctl failed — not "grep found no matches".
  // We then JS-filter to lines mentioning "openclaw" so "no matches" is
  // distinguishable from "command crashed".
  try {
    const { stdout } = await execAsync("launchctl list", {
      timeout: 3000,
    });
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && /openclaw/i.test(l));
    if (lines.length === 0) return "(no openclaw services found)";
    return lines.join("\n");
  } catch (e) {
    const err = e as { stdout?: string; message?: string };
    return `(launchctl failed: ${err.message ?? "unknown"})`;
  }
}

// E2-10: cache the heavy probes (gbrain stats+doctor + launchctl) for a few
// seconds so repeated /settings navigations or rapid reloads don't pile up
// multiple subprocess spawns. Lighter loaders (loadConfig file read,
// loadHealth fetch) stay un-cached so config edits are reflected immediately.
const SETTINGS_PROBE_TTL_MS = 10_000;
let probeCache: {
  gbrain: Awaited<ReturnType<typeof loadGbrain>>;
  launchctlOut: string;
  expiresAt: number;
} | null = null;

async function loadProbes(): Promise<{
  gbrain: Awaited<ReturnType<typeof loadGbrain>>;
  launchctlOut: string;
}> {
  const now = Date.now();
  if (probeCache && probeCache.expiresAt > now) {
    return { gbrain: probeCache.gbrain, launchctlOut: probeCache.launchctlOut };
  }
  const [gbrain, launchctlOut] = await Promise.all([
    loadGbrain(),
    loadLaunchctl(),
  ]);
  probeCache = {
    gbrain,
    launchctlOut,
    expiresAt: now + SETTINGS_PROBE_TTL_MS,
  };
  return { gbrain, launchctlOut };
}

// B#7: never render token characters into the page (RSC payload). Even
// the first/last 4 chars of a Telegram bot token are secret material —
// they leak the chat-id namespace and let an attacker confirm a token
// fragment via observation. Show ONLY presence/absence.
function maskSecret(value: string | undefined): string {
  if (!value) return "(unset)";
  return "configured";
}

async function buildServerData(): Promise<SettingsServerData> {
  // Run independent loads in parallel so a slow `gbrain doctor` or
  // launchctl shellout doesn't serialize behind the (fast) config /
  // health reads.
  const huddleClick = readHuddleClickSettings();
  const [
    cfg,
    health,
    probes,
    emailAudits,
    xState,
    linkedIn,
    voice,
    automations,
    deployStatus,
    autoDeployLaunchctl,
    autoDeployLogTail,
  ] = await Promise.all([
    loadConfig(),
    loadHealth(),
    loadProbes(),
    listEmailAudits(100),
    loadXChannelState(),
    loadLinkedInSnapshot(),
    readVoiceState(),
    loadAutomationSnapshots(),
    readDeployStatus(),
    readLaunchctlState(),
    readLogTail(20),
  ]);
  const { gbrain, launchctlOut } = probes;

  const host = hostname();
  const dashboardHost =
    env.BIND === "0.0.0.0" ? `${host.replace(/\.local$/, "")}.local` : "127.0.0.1";
  const dashboardUrl = `http://${dashboardHost}:${env.PORT}/`;

  const cfgOk = !("__error" in cfg);
  const gateway = cfgOk ? (cfg as OpenClawConfig).gateway ?? {} : {};
  const plugins = cfgOk ? (cfg as OpenClawConfig).plugins?.entries ?? {} : {};
  const telegram = cfgOk ? (cfg as OpenClawConfig).channels?.telegram : undefined;

  const workspacePath = env.OPENCLAW_DIR;

  const channels: SettingsServerData["channels"] = [
    {
      name: "Outlook (email)",
      desc: `${emailAudits.length} local sent-audit file(s) · AppleScript sender`,
      status: "warn",
    },
    {
      name: "LinkedIn",
      desc: linkedIn.profileConfigured
        ? `Playwright profile present · updated ${fmtRelative(linkedIn.profileMtimeIso)}`
        : "Playwright profile missing",
      status: linkedIn.profileConfigured ? "connected" : "disconnected",
    },
    {
      name: "X browser sender",
      desc: `${xState.queue.length} queued · ${xState.sent.length} sent · active sender ${xState.mode.activeSender}`,
      status: xState.browserConfigured ? "connected" : "disconnected",
    },
    {
      name: "Postiz",
      desc: xState.postizConfigured ? "Postiz API key configured" : "Postiz API key missing",
      status: xState.postizConfigured ? "connected" : "disconnected",
    },
    {
      name: "Voice",
      desc: `${voice.todayCount} voice event(s) today · ${voice.rules.length} routing rule(s) · ${voice.status.bridge}`,
      status: voice.status.connected ? "connected" : "warn",
    },
  ];

  // If openclaw.json reveals telegram is configured, expose it as a sixth row.
  if (telegram?.enabled) {
    channels.push({
      name: "Telegram",
      desc: `${health?.telegram?.botUsername ?? "(bot)"} · ${maskSecret(telegram.botToken)}`,
      status: "connected",
    });
  }

  const notifications: SettingsServerData["notifications"] = [
    {
      name: "Telegram",
      desc: telegram?.enabled
        ? `${health?.telegram?.botUsername ?? "(bot)"} · ${maskSecret(telegram.botToken)}`
        : "Telegram is not enabled in openclaw.json",
      status: telegram?.enabled ? "connected" : "disconnected",
    },
    {
      name: "Slack",
      desc: launchctlOut.includes("ai.openclaw.slack-mirror")
        ? "Slack mirror LaunchAgent installed"
        : "Slack mirror LaunchAgent not loaded",
      status: launchctlOut.includes("ai.openclaw.slack-mirror") ? "warn" : "disconnected",
    },
  ];

  const agents: SettingsServerData["agents"] = automations.map(({ name, entry }) => ({
    id: name,
    name,
    desc: entry.cron ? `cron ${entry.cron}` : "manual only",
    lastRun: entry.lastRunAt ? fmtRelative(entry.lastRunAt) : "never",
    enabled: entry.enabled,
  }));

  const gatewayUrl = new URL(env.OPENCLAW_GATEWAY_HTTP);

  return {
    email: env.USER_ID,
    workspaceLabel: basename(env.OPENCLAW_DIR),
    workspacePath,
    hyperConnected: gbrain.pages !== null,
    hyperDocs: gbrain.pages ?? 0,
    hyperLastSync: "local",
    channels,
    agents,
    notifications,
    gateway: {
      url: env.OPENCLAW_GATEWAY_HTTP,
      port: gatewayUrl.port || "(default)",
      bind: gateway.bind ?? "loopback",
      auth: gateway.auth?.mode ?? "(none)",
      plugins: Object.keys(plugins).length,
      connected: health?.gateway === "connected",
    },
    gbrain,
    huddleClick,
    dashboardUrl,
    launchctlOut,
    autoDeploy: {
      status: deployStatus,
      launchctl: autoDeployLaunchctl,
      logTail: autoDeployLogTail,
    },
  };
}

export default async function SettingsPage() {
  const data = await buildServerData();
  return (
    <div className="px-7 pt-7 pb-10">
      <PageHeader
        title="Settings."
        subtitle="Theme, channels, agents, memory. Everything that makes Claw yours."
      />
      <Suspense fallback={null}>
        <SettingsClient data={data} />
      </Suspense>
      <div className="mt-6">
        <PermissionToggle />
      </div>
    </div>
  );
}
