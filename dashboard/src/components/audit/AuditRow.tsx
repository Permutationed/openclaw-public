import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import type { AuditEvent, AuditActor } from "@/server/audit";

const ACTOR_VARIANT: Record<AuditActor, React.ComponentProps<typeof Pill>["variant"]> = {
  claw: "accent",
  user: "info",
  cron: "default",
  system: "default",
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour12: false });
}

function MetaChips({ meta }: { meta?: Record<string, unknown> }) {
  if (!meta) return null;
  const entries = Object.entries(meta).slice(0, 4);
  if (entries.length === 0) return null;
  return (
    <span className="mt-1 inline-flex flex-wrap gap-1.5 align-middle sm:ml-2 sm:mt-0">
      {entries.map(([k, v]) => (
        <code
          key={k}
          className="bg-surface-2 px-1.5 border border-border-soft font-mono text-[11px] text-ink-soft"
        >
          {k}={String(v)}
        </code>
      ))}
    </span>
  );
}

export function AuditRow({ event }: { event: AuditEvent }) {
  return (
    <div className="grid grid-cols-1 gap-2 py-2.5 border-b border-border-soft sm:grid-cols-[90px_1fr_auto] sm:gap-3.5 sm:items-center">
      <span className="font-mono text-[11px] text-ink-soft tabular-nums">
        {formatTime(event.ts)}
      </span>
      <span className="text-sm text-ink min-w-0 break-words">
        <b className="font-mono text-[12px] uppercase tracking-wider mr-2 break-all">
          {event.kind}
        </b>
        <span>{event.what}</span>
        <MetaChips meta={event.meta} />
      </span>
      <Pill variant={ACTOR_VARIANT[event.actor]}>{event.actor}</Pill>
    </div>
  );
}
