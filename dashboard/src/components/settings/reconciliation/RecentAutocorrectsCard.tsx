"use client";
import * as React from "react";
import { Card, CardHeader, CardTitle } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import {
  fetchReconciliationAudit,
  type ReconciliationAuditEvent,
  type ReconciliationAuditResponse,
  type ReconciliationResult,
} from "@/lib/settings/reconciliation-client";

type AuditClient = {
  fetchAudit: (opts?: {
    limit?: number;
    sinceISO?: string;
  }) => Promise<ReconciliationResult<ReconciliationAuditResponse>>;
};

const DEFAULT_CLIENT: AuditClient = {
  fetchAudit: fetchReconciliationAudit,
};

export interface RecentAutocorrectsCardProps {
  client?: AuditClient;
  pollIntervalMs?: number;
  limit?: number;
  confidenceThreshold?: number;
  /** Override `Date.now()` for deterministic tests. */
  now?: number;
  /** DOM id; defaults to a unique id for cross-card scroll targeting. */
  id?: string;
}

/**
 * Floor-based relative time formatter that handles future timestamps and
 * clock skew sensibly. See audit D-RAC-1.
 */
function formatHm(iso: string, now: number): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  const deltaMs = now - t;
  const past = deltaMs >= 0;
  const absSec = Math.abs(deltaMs) / 1000;
  if (absSec < 45) return past ? "just now" : "in seconds";
  if (absSec < 60 * 60) {
    const m = Math.floor(absSec / 60);
    return past ? `${m}m ago` : `in ${m}m`;
  }
  if (absSec < 60 * 60 * 24) {
    const h = Math.floor(absSec / 3600);
    return past ? `${h}h ago` : `in ${h}h`;
  }
  const d = Math.floor(absSec / 86400);
  return past ? `${d}d ago` : `in ${d}d`;
}

function actionPillVariant(actionType: string): "ok" | "accent" | "default" {
  if (actionType === "/correct") return "ok";
  if (actionType === "answered") return "accent";
  return "default";
}

export function RecentAutocorrectsCard({
  client = DEFAULT_CLIENT,
  pollIntervalMs = 60_000,
  limit = 6,
  confidenceThreshold = 0.85,
  now,
  id,
}: RecentAutocorrectsCardProps) {
  // Stable per-instance id when none is passed in — prevents duplicate DOM
  // ids if more than one card renders on the same page (D-RAC-6).
  const generatedId = React.useId();
  const cardId = id ?? `recent-autocorrects-${generatedId}`;

  const [events, setEvents] = React.useState<ReconciliationAuditEvent[] | null>(null);
  const [degraded, setDegraded] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    const refresh = async () => {
      // Compute sinceISO at refresh time (sliding 24h window) — D-RAC-2.
      const sinceISO = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      try {
        const r = await client.fetchAudit({ limit, sinceISO });
        if (!alive) return;
        setEvents(r.data.events);
        setDegraded(
          r.source === "stub-fallback" && r.error ? r.error : null,
        );
      } catch {
        // The client envelope handles read failures via stub-fallback, so
        // a thrown rejection here is unexpected — leave events as-is.
      }
    };
    void refresh();
    const intervalId = setInterval(refresh, pollIntervalMs);
    return () => {
      alive = false;
      clearInterval(intervalId);
    };
  }, [client, limit, pollIntervalMs]);

  const tNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const isLoading = events === null;
  const isEmpty = !isLoading && events.length === 0;

  return (
    <Card id={cardId}>
      <CardHeader>
        <CardTitle>Recent autocorrects · last {limit}</CardTitle>
        <Pill>≥ {confidenceThreshold.toFixed(2)} confidence</Pill>
      </CardHeader>
      {degraded && (
        <div
          role="status"
          data-audit-banner
          className="border-b-2 border-border-soft bg-surface-2 px-4 py-1.5 font-mono text-[11px] text-ink"
        >
          <span className="text-warn font-bold">DEGRADED:</span>{" "}
          <span>{degraded}</span>
        </div>
      )}
      <div className="font-mono text-[11px]">
        {isLoading ? (
          <div className="px-4 py-4 text-ink-mute">loading…</div>
        ) : isEmpty ? (
          <div className="px-4 py-4 text-ink-mute">
            No autocorrects in this window.
          </div>
        ) : (
          events.map((ev, i) => {
            const isLast = i === events.length - 1;
            // Compare on the SAME rounded value used for display (D-RAC-4).
            const conf = typeof ev.confidence === "number" ? ev.confidence : null;
            const confDisplay = conf === null ? "—" : conf.toFixed(2);
            const confDisplayNum = conf === null ? null : Number(confDisplay);
            const meetsThreshold =
              confDisplayNum !== null && confDisplayNum >= confidenceThreshold;
            return (
              <div
                key={ev.id}
                data-audit-row
                className={
                  "px-4 py-2.5 grid grid-cols-[80px_110px_minmax(0,1fr)_60px] gap-2.5 items-center" +
                  (isLast ? "" : " border-b border-border-soft")
                }
              >
                <span className="text-ink-mute">{formatHm(ev.timestamp, tNow)}</span>
                <span>
                  <Pill data-action-pill variant={actionPillVariant(ev.actionType)}>
                    {ev.actionType}
                  </Pill>
                </span>
                <span
                  className="text-ink truncate"
                  title={ev.description}
                >
                  {ev.description}
                </span>
                <span
                  className={
                    meetsThreshold
                      ? "text-accent text-right"
                      : "text-ink-mute text-right"
                  }
                >
                  {confDisplay}
                </span>
              </div>
            );
          })
        )}
      </div>
    </Card>
  );
}
