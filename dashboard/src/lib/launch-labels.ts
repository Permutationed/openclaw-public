export interface LaunchService {
  label: string;
  /** Whether OpenClaw may bootout/bootstrap this service on its own. The
   * dashboard's own label is intentionally not safeToDisable — use the
   * restart_dashboard tool for self-restart. */
  safeToDisable: boolean;
}

// E2-25: this is the canonical safe-list. Adding a new ai.openclaw.* launchd
// service requires appending to this array — otherwise the dashboard treats
// the new service as unknown / unsafe-to-disable and won't surface controls
// for it. The fail-safe direction (deny by default) is intentional, but
// surprises operators when a freshly-installed component is invisible.
export const OPENCLAW_SERVICES: readonly LaunchService[] = [
  { label: "ai.openclaw.dashboard", safeToDisable: false },
  { label: "ai.openclaw.gateway", safeToDisable: true },
  { label: "ai.openclaw.qdrant", safeToDisable: true },
  { label: "ai.openclaw.approval-bridge", safeToDisable: true },
] as const;

export const DASHBOARD_LABEL = "ai.openclaw.dashboard";

export const SAFE_SERVICE_LABELS: ReadonlySet<string> = new Set(
  OPENCLAW_SERVICES.filter((s) => s.safeToDisable).map((s) => s.label),
);

export const SERVICE_LABELS: readonly string[] = OPENCLAW_SERVICES.map(
  (s) => s.label,
);
