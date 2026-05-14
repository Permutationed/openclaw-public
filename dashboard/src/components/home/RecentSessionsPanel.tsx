"use client";
import Link from "next/link";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Pill, type PillProps } from "@/components/ui/Pill";
import { DataTable, type DataTableColumn } from "@/components/ui/DataTable";

export type RecentSession = {
  id: string;
  channel: string;
  subject: string;
  state: "sent" | "hold" | "draft" | "failed" | string;
  duration: string;
};

const STATE_VARIANT: Record<string, PillProps["variant"]> = {
  sent: "ok",
  hold: "warn",
  failed: "err",
  draft: "default",
  // Home page renders "active" sessions; without an explicit mapping
  // they fell through to the neutral default style which is misleading.
  active: "ok",
  running: "ok",
};

const COLUMNS: DataTableColumn<RecentSession & Record<string, unknown>>[] = [
  {
    key: "id",
    header: "id",
    className: "font-mono text-xs text-ink-soft",
  },
  {
    key: "channel",
    header: "channel",
    className: "font-mono text-xs text-ink-soft uppercase",
  },
  {
    key: "subject",
    header: "subject",
    render: (row) => (
      <span className="text-ink font-medium">{row.subject}</span>
    ),
  },
  {
    key: "state",
    header: "state",
    render: (row) => (
      <Pill variant={STATE_VARIANT[row.state] ?? "default"}>{row.state}</Pill>
    ),
  },
  {
    key: "duration",
    header: "dur",
    align: "right",
    className: "font-mono text-xs text-ink-soft",
  },
];

export type RecentSessionsPanelProps = {
  sessions: RecentSession[];
};

export function RecentSessionsPanel({ sessions }: RecentSessionsPanelProps) {
  return (
    <Panel>
      <PanelHeader
        title="Recent sessions"
        // BUG_AUDIT #064 — /sessions doesn't exist (in the Sidebar test's
        // DEAD_ROUTES list). The canonical "sessions" view lives in
        // /history?tab=transcripts; the command palette already routes
        // its "go-sessions" command there. Point this affordance at the
        // same canonical destination so clicking it actually lands
        // somewhere.
        action={
          <Link
            href="/history?tab=transcripts"
            className="font-mono text-xs text-ink-soft hover:text-accent"
          >
            view all →
          </Link>
        }
      />
      <DataTable<RecentSession & Record<string, unknown>>
        columns={COLUMNS}
        rows={sessions as Array<RecentSession & Record<string, unknown>>}
      />
    </Panel>
  );
}
