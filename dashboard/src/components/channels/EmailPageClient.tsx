"use client";
import * as React from "react";
import { EmailTabsNav, type EmailTabKey } from "./email/EmailTabsNav";
import { ImportantInboxTab } from "./email/ImportantInboxTab";
import { OutboundTab } from "./email/OutboundTab";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

/**
 * EmailPageClient — 2-tab orchestrator for the redesigned email page.
 *
 * Renders the EmailTabsNav strip (with live inbox/outbound counts) and
 * mounts the ImportantInboxTab or OutboundTab based on the active tab.
 * Counts refresh on mount and every 60s; a fetch failure leaves counts at
 * their last known value.
 */

interface EmailCountsSnapshot {
  inbox: number;
  outbound: number;
}

export function EmailPageClient() {
  const [tab, setTab] = React.useState<EmailTabKey>("inbox");
  const [counts, setCounts] = React.useState<EmailCountsSnapshot>({
    inbox: 0,
    outbound: 0,
  });

  // BUG_AUDIT #089 — migrate the 60s poller onto useAbortablePoll so the
  // requests abort on unmount, pause when the tab is hidden, and don't
  // overlap with each other. Failures leave counts at their last-known
  // value rather than zeroing them.
  const fetchCounts = React.useCallback(
    async (signal: AbortSignal): Promise<EmailCountsSnapshot> => {
      const [todoRes, campRes] = await Promise.all([
        fetch("/api/email/todo", { signal, cache: "no-store" }),
        fetch("/api/email/campaigns", { signal, cache: "no-store" }),
      ]);
      let inbox = counts.inbox;
      let outbound = counts.outbound;
      if (todoRes.ok) {
        const j = (await todoRes.json()) as { actions?: unknown };
        inbox = Array.isArray(j.actions) ? j.actions.length : 0;
      }
      if (campRes.ok) {
        const j = (await campRes.json()) as {
          campaigns?: Array<{ status?: string }>;
        };
        outbound = (j.campaigns ?? []).filter(
          (c) => c.status === "active" || c.status === "scheduled",
        ).length;
      }
      return { inbox, outbound };
    },
    // We intentionally re-create the closure when counts change so the
    // fallback value reflects the freshest state on partial-success rounds.
    [counts.inbox, counts.outbound],
  );

  useAbortablePoll<EmailCountsSnapshot>({
    fetcher: fetchCounts,
    intervalMs: 60_000,
    pauseWhenHidden: true,
    onSuccess: (next) => setCounts(next),
    onError: () => {
      // Keep last-known counts on transient failures (#089).
    },
  });

  const inboxCount = counts.inbox;
  const outboundCount = counts.outbound;

  return (
    <div className="bg-surface min-h-full">
      <EmailTabsNav
        active={tab}
        onChange={setTab}
        inboxCount={inboxCount}
        outboundCount={outboundCount}
      />
      {tab === "inbox" && <ImportantInboxTab />}
      {tab === "outbound" && <OutboundTab />}
    </div>
  );
}
