"use client";
import * as React from "react";
import { DaemonStatusCard } from "./DaemonStatusCard";
import { BehaviorCard } from "./BehaviorCard";
import { ConnectedSourcesCard } from "./ConnectedSourcesCard";
import { RecentAutocorrectsCard } from "./RecentAutocorrectsCard";
import type { ReconciliationSettings } from "@/lib/settings/reconciliation-client";

const AUDIT_CARD_ID = "recent-autocorrects";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function ReconciliationPanel() {
  const [threshold, setThreshold] = React.useState<number>(0.85);
  /**
   * `error` is { id, message } so repeated identical messages still bump the
   * key and re-trigger assistive-tech announcements (D-PNL-5).
   */
  const [error, setError] = React.useState<{ id: number; message: string } | null>(null);
  const refErrorId = React.useRef(0);

  const handleSettingsChange = React.useCallback(
    (next: ReconciliationSettings) => {
      // Mirror threshold so the audit card pill stays in sync (D-PNL-2).
      setThreshold(next.autoCorrectConfidenceThreshold);
      // A successful settings change clears any prior error (D-PNL-3).
      setError(null);
    },
    [],
  );

  const handleError = React.useCallback((message: string | null) => {
    if (!message) {
      setError(null);
      return;
    }
    refErrorId.current += 1;
    setError({ id: refErrorId.current, message });
  }, []);

  function scrollToAudit() {
    if (typeof document === "undefined") return;
    const el = document.getElementById(AUDIT_CARD_ID);
    if (!el || typeof el.scrollIntoView !== "function") return;
    const reduced = prefersReducedMotion();
    try {
      el.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
    } catch {
      // Older browsers may not accept ScrollIntoViewOptions — fall back.
      el.scrollIntoView();
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {error ? (
        <div
          key={error.id}
          role="alert"
          className="lg:col-span-2 border-2 border-err bg-surface px-3 py-2 font-mono text-xs text-err"
        >
          {error.message}
        </div>
      ) : null}
      <DaemonStatusCard onViewAuditLog={scrollToAudit} />
      <BehaviorCard onError={handleError} onSettingsChange={handleSettingsChange} />
      <div className="lg:col-span-2">
        <ConnectedSourcesCard onError={handleError} />
      </div>
      <div className="lg:col-span-2">
        <RecentAutocorrectsCard
          confidenceThreshold={threshold}
          id={AUDIT_CARD_ID}
        />
      </div>
    </div>
  );
}
