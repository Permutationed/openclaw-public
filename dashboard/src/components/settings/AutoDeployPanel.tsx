"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { fmtRelative } from "@/lib/utils";
import { SettingGroup } from "./SettingGroup";
import { SettingRow } from "./SettingRow";

type DeployStatusKind = "success" | "failed" | "running" | "unknown";

export type AutoDeployData = {
  status: {
    status: DeployStatusKind;
    startedAt?: string;
    finishedAt?: string;
    durationMs?: number;
    step?: string;
    sha?: string;
    branch?: string;
    commitDate?: string;
    commitMessage?: string;
    error?: string;
  };
  launchctl: {
    installed: boolean;
    paused: boolean;
    plistPresent?: boolean;
    // BUG_AUDIT #051 — surfaced when `launchctl print` failed for a reason
    // other than "service not loaded" (timeout / permission / missing
    // binary). Both fields are optional so older API responses still parse.
    error?: string;
    errorKind?: "timeout" | "killed" | "permission" | "missing-binary" | "unknown";
  };
  logTail: string;
};

function fmtAbsolute(iso?: string): string {
  if (!iso) return "never";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "never";
  return new Date(t).toISOString();
}

/** Render absolute on first paint (matches SSR), upgrade to relative after mount; ticks every 30s. */
function RelativeTimestamp({ iso }: { iso?: string }) {
  // tick=0 means "pre-mount, render absolute"; setTick(1) in the effect flips to relative and the interval keeps advancing.
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    setTick(1);
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  if (!iso) return <>never</>;
  if (tick === 0) return <>{fmtAbsolute(iso)}</>;
  return <>{fmtRelative(iso, { fallback: "never" })}</>;
}

function fmtDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 100) / 10;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s - m * 60);
  return `${m}m ${rem}s`;
}

const STATUS_BADGE: Record<DeployStatusKind, { variant: "ok" | "err" | "warn" | "default"; label: string }> = {
  success: { variant: "ok", label: "success" },
  failed: { variant: "err", label: "failed" },
  running: { variant: "warn", label: "running" },
  unknown: { variant: "default", label: "never" },
};

function statusBadge(s: DeployStatusKind) {
  const { variant, label } = STATUS_BADGE[s];
  return <Pill variant={variant}>{label}</Pill>;
}

export function AutoDeployPanel({ data }: { data: AutoDeployData }) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const router = useRouter();

  async function call(path: string, label: string) {
    setBusy(label);
    setNotice(null);
    try {
      const res = await fetch(path, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `${path} failed`);
      setNotice(`${label}: ok`);
      router.refresh();
    } catch (e) {
      setNotice(`${label}: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  }

  const { status, launchctl, logTail } = data;
  const sha = status.sha ?? "—";
  const branch = status.branch ?? "main";
  const commitMsg = status.commitMessage ?? "";
  // BUG_AUDIT #051 — distinguish a real "service not loaded" (paused) from a
  // launchctl probe failure (timeout / permission / missing binary). The
  // legacy UI lumped both into "paused", which masked broken probes.
  const probeError = launchctl.error;
  const canResume = !launchctl.installed && launchctl.plistPresent !== false && !probeError;
  const scheduleText = probeError
    ? `launchctl probe failed (${launchctl.errorKind ?? "unknown"}) — install/paused state unknown`
    : launchctl.installed
      ? "Every hour (launchd: ai.openclaw.auto-deploy)"
      : canResume
        ? "Paused — LaunchAgent plist is installed and ready to resume"
        : "Not installed — run scripts/install-auto-deploy.sh";
  const scheduleBadge = probeError
    ? { variant: "warn" as const, label: "probe-error" }
    : launchctl.installed
      ? { variant: "ok" as const, label: "active" }
      : canResume
        ? { variant: "warn" as const, label: "paused" }
        : { variant: "default" as const, label: "missing" };

  return (
    <div id="auto-deploy" className="scroll-mt-20">
      <SettingGroup
        title="Auto-Deploy"
        desc="Pulls main from GitHub every hour, rebuilds, and restarts the dashboard. Status updates here."
      >
        <SettingRow
          first
          skey="Current build"
          sdesc={
            <span>
              <span className="font-mono text-ink">{sha}</span>
              {" · "}
              {branch}
              {status.commitDate ? (
                <>
                  {" · "}
                  <RelativeTimestamp iso={status.commitDate} />
                </>
              ) : null}
              {commitMsg ? (
                <span className="block text-ink-mute mt-0.5 truncate max-w-md">
                  {commitMsg}
                </span>
              ) : null}
            </span>
          }
        />
        <SettingRow
          skey="Last deploy"
          sdesc={
            <span>
              <RelativeTimestamp iso={status.finishedAt ?? status.startedAt} />
              {" · "}
              duration {fmtDuration(status.durationMs)}
              {status.step ? ` · step ${status.step}` : ""}
              {status.error ? (
                <span className="block text-err mt-0.5 truncate max-w-md">
                  {status.error}
                </span>
              ) : null}
            </span>
          }
        >
          {statusBadge(status.status)}
        </SettingRow>
        <SettingRow
          skey="Schedule"
          sdesc={scheduleText}
        >
          <Pill variant={scheduleBadge.variant}>{scheduleBadge.label}</Pill>
        </SettingRow>
        <SettingRow
          skey="Recent log"
          sdesc={
            logTail ? (
              <pre
                aria-label="Auto-deploy log tail"
                className="font-mono text-[10px] text-ink-soft whitespace-pre-wrap mt-1 max-h-48 overflow-auto"
                tabIndex={0}
              >
                {logTail}
              </pre>
            ) : (
              "(no log yet)"
            )
          }
        />
        <SettingRow
          skey="Actions"
          sdesc={notice ?? "Trigger a deploy now, or pause/resume the hourly cron."}
        >
          <Button
            size="sm"
            variant="primary"
            disabled={busy !== null}
            onClick={() => call("/api/auto-deploy/run", "Deploy now")}
          >
            {busy === "Deploy now" ? "…" : "Deploy now"}
          </Button>
          {launchctl.installed ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => call("/api/auto-deploy/pause", "Pause")}
            >
              Pause
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null || !canResume}
              onClick={() => call("/api/auto-deploy/resume", "Resume")}
            >
              Resume
            </Button>
          )}
        </SettingRow>
      </SettingGroup>
    </div>
  );
}
