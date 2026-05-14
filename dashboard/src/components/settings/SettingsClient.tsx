"use client";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { AutoDeployPanel, type AutoDeployData } from "./AutoDeployPanel";
import { SettingsNav, SETTINGS_TABS } from "./SettingsNav";
import { SettingGroup } from "./SettingGroup";
import { SettingRow } from "./SettingRow";
import { Toggle } from "./Toggle";
import { ThemeSwitcher } from "./ThemeSwitcher";
import { ReconciliationPanel } from "./reconciliation/ReconciliationPanel";
import { Button, Input } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { DataTable } from "@/components/ui/DataTable";
import { useDensity } from "@/lib/density";
import { useReducedMotion } from "@/lib/motion";
import { cn } from "@/lib/utils";

export type SettingsServerData = {
  email: string;
  workspaceLabel: string;
  workspacePath: string;
  hyperConnected: boolean;
  hyperDocs: number;
  hyperLastSync: string;
  channels: Array<{
    name: string;
    desc: string;
    status: "connected" | "disconnected" | "warn";
  }>;
  agents: Array<{
    id: string;
    name: string;
    desc: string;
    lastRun: string;
    enabled: boolean;
  }>;
  notifications: Array<{
    name: string;
    desc: string;
    status: "connected" | "disconnected" | "warn";
  }>;
  gateway: {
    url: string;
    port: number | string;
    bind: string;
    auth: string;
    plugins: number;
    connected: boolean;
  };
  gbrain: {
    pages: number | null;
    chunks: number | null;
    embedded: number | null;
    status: string;
    score: number;
  };
  huddleClick: {
    mode: "coordinate-first" | "accessibility-first";
    defaultMode: "coordinate-first" | "accessibility-first";
    modes: readonly ("coordinate-first" | "accessibility-first")[];
    source: "file" | "default";
    updatedAt?: string;
  };
  dashboardUrl: string;
  launchctlOut: string;
  autoDeploy: AutoDeployData;
};

const SHORTCUTS: Array<{ action: string; shortcut: string }> = [
  { action: "Open command palette", shortcut: "⌘K" },
  { action: "Navigate down (lists)", shortcut: "j" },
  { action: "Navigate up (lists)", shortcut: "k" },
  { action: "Approve action", shortcut: "y" },
  { action: "Reject action", shortcut: "n" },
  { action: "Edit action draft", shortcut: "e" },
  { action: "Defer / decline", shortcut: "d" },
  { action: "Go to home", shortcut: "g h" },
  { action: "Go to LinkedIn", shortcut: "g l" },
  { action: "Go to email", shortcut: "g e" },
  { action: "Go to settings", shortcut: "g s" },
  { action: "Close modal / palette", shortcut: "esc" },
];

type HuddleClickMode = SettingsServerData["huddleClick"]["mode"];

function SegmentedDensity() {
  const { density, setDensity } = useDensity();
  return (
    <div className="flex border-2 border-ink">
      {(["comfortable", "compact"] as const).map((d) => {
        const active = density === d;
        return (
          <button
            key={d}
            type="button"
            onClick={() => setDensity(d)}
            aria-pressed={active}
            className={cn(
              "h-8 px-3 font-mono text-xs font-bold uppercase tracking-wider",
              active ? "bg-accent text-accent-fg" : "bg-surface text-ink",
            )}
          >
            {d === "comfortable" ? "Comfortable" : "Compact"}
          </button>
        );
      })}
    </div>
  );
}

export function SettingsClient({ data }: { data: SettingsServerData }) {
  const sp = useSearchParams();
  const tabFromUrl = sp?.get("tab") ?? "appearance";
  const validTab = SETTINGS_TABS.find((t) => t.id === tabFromUrl)?.id ?? "appearance";

  // local-only toggle state for not-yet-wired prefs
  const [matchSystem, setMatchSystem] = useState(false);
  const { motion, setMotion } = useReducedMotion();
  const reduceMotion = motion === "reduced";
  const setReduceMotion = (v: boolean) => setMotion(v ? "reduced" : "system");
  const [analytics, setAnalytics] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [gatewayUrlDraft, setGatewayUrlDraft] = useState(data.gateway.url);
  const [huddleClickMode, setHuddleClickModeState] = useState<HuddleClickMode>(
    data.huddleClick.mode,
  );

  function resetUiPrefs() {
    try {
      localStorage.removeItem("openclaw-theme");
      localStorage.removeItem("openclaw-density");
      localStorage.removeItem("openclaw-motion");
      // Force reload so the inline NO_FOUC script reseeds <html>.
      window.location.reload();
    } catch {}
  }

  function goChannel(name: string) {
    const lower = name.toLowerCase().trim();
    const KNOWN: Record<string, string> = {
      "outlook (email)": "/email",
      linkedin: "/linkedin",
      "x browser sender": "/x",
      postiz: "/x",
    };
    if (KNOWN[lower]) window.location.href = KNOWN[lower];
    else setNotice(`${name} has no dashboard setup page yet.`);
  }

  async function runFlow(name: string) {
    // BUG_AUDIT #072 — `busy` already tracks the running flow id, but the
    // synchronous tick between click and React commit lets a second
    // click on a DIFFERENT flow's button slip past the `disabled` prop
    // (which only disables the running one). Refuse the call here if
    // any flow is in flight.
    if (busy !== null) return;
    setBusy(name);
    setNotice(`Running ${name}...`);
    try {
      const res = await fetch(`/api/flows/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; ok?: boolean };
      if (!res.ok) throw new Error(data.error ?? `status ${res.status}`);
      setNotice(`${name} finished${data.ok === false ? " with warnings" : ""}.`);
    } catch (err) {
      setNotice(`${name} failed: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  async function sweepStale() {
    setBusy("gbrain");
    setNotice("Sweeping stale gbrain embeddings...");
    try {
      const res = await fetch("/api/kg/sweep-stale", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `status ${res.status}`);
      setNotice("gbrain stale sweep completed.");
    } catch (err) {
      setNotice(`gbrain sweep failed: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  async function setHuddleClickMode(mode: HuddleClickMode) {
    setBusy("huddle-click-mode");
    setNotice(`Switching huddle clicks to ${mode}...`);
    try {
      const res = await fetch("/api/huddle/click-mode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        mode?: HuddleClickMode;
      };
      if (!res.ok) throw new Error(body.error ?? `status ${res.status}`);
      if (body.mode) setHuddleClickModeState(body.mode);
      setNotice(`Huddle click strategy set to ${body.mode ?? mode}.`);
    } catch (err) {
      setNotice(`Huddle click strategy failed: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  function exportSettings() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "openclaw-settings.json";
    a.click();
    // Defer revocation: a.click() schedules the download asynchronously
    // in some browsers; immediate revoke can drop the file. Mirrors
    // SessionsClient.exportVisible.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setNotice("Settings snapshot exported.");
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[240px_1fr] gap-4.5">
      <SettingsNav activeId={validTab} />
      <div>
        {notice ? (
          <div className="mb-3 border-2 border-ink bg-surface px-3 py-2 font-mono text-xs text-ink-soft">
            {notice}
          </div>
        ) : null}
        {validTab === "appearance" && (
          <>
            <SettingGroup
              title="Theme"
              desc="Two flavors of the brutalist design system. Switch any time — propagates to every page instantly."
            >
              <div className="-mt-2">
                <ThemeSwitcher />
              </div>
              <SettingRow
                first
                skey="Match system color scheme"
                sdesc="Use light variant of B/C in light mode, switch to dark adaptation at night. (Phase 2 — not yet implemented.)"
                className="mt-3"
              >
                <Toggle
                  checked={matchSystem}
                  onChange={setMatchSystem}
                  ariaLabel="Match system color scheme"
                />
              </SettingRow>
              <SettingRow
                skey="Density"
                sdesc="Comfortable / Compact — affects row heights, spacing, group padding."
              >
                <SegmentedDensity />
              </SettingRow>
              <SettingRow
                skey="Reduce motion"
                sdesc="Disable hover transforms and ticker animation."
              >
                <Toggle
                  checked={reduceMotion}
                  onChange={setReduceMotion}
                  ariaLabel="Reduce motion"
                />
              </SettingRow>
            </SettingGroup>
          </>
        )}

        {validTab === "account" && (
          <SettingGroup title="Account" desc="Identity and authentication.">
            <SettingRow
              first
              skey="User id"
              sdesc={data.email}
              monoDesc
            >
              <Button size="sm" onClick={() => setNotice("User id is read from the local OpenClaw environment for this install.")}>Change</Button>
            </SettingRow>
            <SettingRow
              skey="Workspace"
              sdesc={`${data.workspaceLabel} · ${data.workspacePath}`}
              monoDesc
            >
              <Button size="sm" onClick={() => setNotice(`Workspace is fixed to ${data.workspacePath} for this live dashboard.`)}>Switch</Button>
            </SettingRow>
            <SettingRow
              skey="Hyper memory"
              sdesc={
                data.hyperConnected
                  ? `Connected · ${data.hyperDocs} documents · last sync ${data.hyperLastSync}`
                  : "Not connected"
              }
            >
              <Pill variant={data.hyperConnected ? "ok" : "default"}>
                {data.hyperConnected ? "live" : "off"}
              </Pill>
            </SettingRow>
          </SettingGroup>
        )}

        {validTab === "channels" && (
          <SettingGroup
            title="Channels"
            desc="External services Claw can act on your behalf in."
          >
            {data.channels.map((ch, i) => (
              <SettingRow
                key={ch.name}
                first={i === 0}
                skey={ch.name}
                sdesc={ch.desc}
                monoDesc={ch.status === "connected"}
              >
                {ch.status === "connected" ? (
                  <Pill variant="ok">connected</Pill>
                ) : ch.status === "warn" ? (
                  <Pill variant="warn">degraded</Pill>
                ) : (
                  <Button size="sm" variant="primary" onClick={() => goChannel(ch.name)}>
                    Connect
                  </Button>
                )}
              </SettingRow>
            ))}
          </SettingGroup>
        )}

        {validTab === "agents" && (
          <div className="space-y-4">
            <SettingGroup
              title="Agents"
              desc="Background agents Claw runs on cron schedules. Toggle off to pause."
            >
              {data.agents.length === 0 ? (
                <SettingRow
                  first
                  skey="No automations configured"
                  sdesc="The local automations state file has no flows."
                >
                  <Pill variant="default">empty</Pill>
                </SettingRow>
              ) : (
                data.agents.map((a, i) => (
                  <SettingRow
                    key={a.id}
                    first={i === 0}
                    skey={a.name}
                    sdesc={`${a.desc} · last run ${a.lastRun}`}
                    monoDesc
                  >
                    {/* BUG_AUDIT #072 — disable ALL run buttons while any
                        flow is in flight, not just the one that's running.
                        Concurrent flows from the UI used to spawn parallel
                        background work that the operator couldn't see. */}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => void runFlow(a.id)}
                    >
                      {busy === a.id ? "Running..." : "Run now"}
                    </Button>
                    <Pill variant={a.enabled ? "ok" : "default"}>
                      {a.enabled ? "enabled" : "off"}
                    </Pill>
                  </SettingRow>
                ))
              )}
            </SettingGroup>
            <SettingGroup
              title="Plugins"
              desc="Gateway plugin inventory loaded from the local OpenClaw config."
            >
              <SettingRow
                first
                skey="Configured plugins"
                sdesc={`${data.gateway.plugins} plugin entr${data.gateway.plugins === 1 ? "y" : "ies"} configured`}
              >
                <Pill variant={data.gateway.plugins > 0 ? "ok" : "default"}>
                  {data.gateway.plugins > 0 ? "ready" : "empty"}
                </Pill>
              </SettingRow>
            </SettingGroup>
          </div>
        )}

        {validTab === "reconciliation" && <ReconciliationPanel />}

        {validTab === "memory" && (
          <SettingGroup
            title="Memory & Knowledge"
            desc="Hyper sync, gbrain index, and retention rules."
          >
            <SettingRow
              first
              skey="Hyper memory"
              sdesc={
                data.hyperConnected
                  ? `Connected · ${data.hyperDocs} documents · last sync ${data.hyperLastSync}`
                  : "Not connected"
              }
            >
              <Pill variant={data.hyperConnected ? "ok" : "default"}>
                {data.hyperConnected ? "live" : "off"}
              </Pill>
            </SettingRow>
            <SettingRow
              skey="gbrain index"
              sdesc={
                data.gbrain.pages !== null
                  ? `${data.gbrain.pages} pages · ${data.gbrain.chunks} chunks · ${data.gbrain.embedded} embedded · score ${data.gbrain.score}`
                  : "gbrain stats unavailable"
              }
              monoDesc
            >
              <Button size="sm" disabled={busy === "gbrain"} onClick={() => void sweepStale()}>
                {busy === "gbrain" ? "Sweeping..." : "Sweep stale"}
              </Button>
            </SettingRow>
            <SettingRow
              skey="Retention policy"
              sdesc="No dashboard retention policy is configured in the local state."
            >
              <Pill variant="default">manual</Pill>
            </SettingRow>
          </SettingGroup>
        )}

        {validTab === "api" && (
          <SettingGroup
            title="API & Gateway"
            desc="Local OpenClaw gateway routes plugin calls."
          >
            <SettingRow
              first
              skey="Gateway URL"
              sdesc="Editable local endpoint used by gateway clients."
              monoDesc
            >
              <Input
                aria-label="Gateway URL"
                value={gatewayUrlDraft}
                onChange={(e) => setGatewayUrlDraft(e.target.value)}
                className="w-[min(32rem,55vw)]"
              />
            </SettingRow>
            <SettingRow
              skey="Gateway port"
              sdesc={`port ${data.gateway.port} · bind ${data.gateway.bind} · auth ${data.gateway.auth}`}
              monoDesc
            >
              <Pill variant={data.gateway.connected ? "ok" : "warn"}>
                {data.gateway.connected ? "connected" : "down"}
              </Pill>
            </SettingRow>
            <SettingRow
              skey="Plugins"
              sdesc={`${data.gateway.plugins} plugin entries configured`}
            >
              <Button size="sm" variant="ghost" onClick={() => setNotice("Restart gateway is intentionally not exposed from the live dashboard. Use launchd from the Mac if needed.")}>
                Restart gateway
              </Button>
            </SettingRow>
            <SettingRow
              skey="Dashboard URL"
              sdesc={data.dashboardUrl}
              monoDesc
            />
            <SettingRow
              skey="Slack huddle clicks"
              sdesc={
                huddleClickMode === "coordinate-first"
                  ? "Coordinate-first: fastest path, falls back to Slack accessibility."
                  : "Accessibility-first: presses Slack UI elements before coordinate fallbacks."
              }
            >
              <div className="flex border-2 border-ink">
                {(["coordinate-first", "accessibility-first"] as const).map((mode) => {
                  const active = huddleClickMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={busy === "huddle-click-mode"}
                      aria-pressed={active}
                      onClick={() => void setHuddleClickMode(mode)}
                      className={cn(
                        "h-8 px-3 font-mono text-xs font-bold uppercase tracking-wider disabled:opacity-50",
                        active ? "bg-accent text-accent-fg" : "bg-surface text-ink",
                      )}
                    >
                      {mode === "coordinate-first" ? "Coordinate" : "Accessibility"}
                    </button>
                  );
                })}
              </div>
            </SettingRow>
          </SettingGroup>
        )}

        {validTab === "notifications" && (
          <SettingGroup
            title="Notifications"
            desc="Where Claw can ping you when human approval is needed."
          >
            {data.notifications.map((n, i) => (
              <SettingRow
                key={n.name}
                first={i === 0}
                skey={n.name}
                sdesc={n.desc}
              >
                <Pill
                  variant={
                    n.status === "connected"
                      ? "ok"
                      : n.status === "warn"
                        ? "warn"
                        : "default"
                  }
                >
                  {n.status}
                </Pill>
              </SettingRow>
            ))}
          </SettingGroup>
        )}

        {validTab === "keyboard" && (
          <SettingGroup
            title="Keyboard"
            desc="Built-in shortcuts. All work globally except where noted."
          >
            <div className="border-2 border-ink">
              <DataTable
                columns={[
                  { key: "action", header: "Action" },
                  { key: "shortcut", header: "Shortcut", align: "right" },
                ]}
                rows={SHORTCUTS}
              />
            </div>
          </SettingGroup>
        )}

        {validTab === "privacy" && (
          <SettingGroup
            title="Privacy"
            desc="Astraea desktop app is on-prem. Nothing leaves your laptop unless you say so."
          >
            <SettingRow
              first
              skey="Anonymized analytics"
              sdesc="Send opt-in usage telemetry to Astraea (off by default)."
            >
              <Toggle
                checked={analytics}
                onChange={setAnalytics}
                ariaLabel="Anonymized analytics"
              />
            </SettingRow>
            <SettingRow
              skey="Local-only mode"
              sdesc="All data stays in ~/.openclaw on this machine."
            >
              <Pill variant="ok">on</Pill>
            </SettingRow>
          </SettingGroup>
        )}

        {validTab === "advanced" && (
          <>
            <SettingGroup
              title="Advanced"
              desc="Power-user controls. Read tooltips before clicking."
            >
              <SettingRow
                first
                skey="Reset all UI preferences"
                sdesc="Clears theme, density, and toggle state. Reloads the page."
              >
                <Button size="sm" variant="danger" onClick={resetUiPrefs}>
                  Reset
                </Button>
              </SettingRow>
              <SettingRow
                skey="Export settings"
                sdesc="Download a .json snapshot of your local preferences."
              >
                <Button size="sm" variant="ghost" onClick={exportSettings}>
                  Export
                </Button>
              </SettingRow>
              <SettingRow
                skey="Import settings"
                sdesc="Restore from a previously exported .json snapshot."
              >
                <Button size="sm" variant="ghost" onClick={() => setNotice("Import is not enabled yet because it would overwrite local settings.")}>
                  Import
                </Button>
              </SettingRow>
              <SettingRow
                skey="LaunchAgents"
                sdesc={data.launchctlOut.split("\n")[0] ?? "(none)"}
                monoDesc
              />
            </SettingGroup>
            <AutoDeployPanel data={data.autoDeploy} />
          </>
        )}
      </div>
    </div>
  );
}
