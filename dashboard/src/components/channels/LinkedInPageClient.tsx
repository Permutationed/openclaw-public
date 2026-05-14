"use client";
import * as React from "react";
import {
  LinkedInTabsNav,
  type LinkedInTabKey,
} from "./linkedin/LinkedInTabsNav";

export function LinkedInPageClient() {
  const [tab, setTab] = React.useState<LinkedInTabKey>("campaign");

  return (
    <div className="bg-surface min-h-full">
      <LinkedInTabsNav
        active={tab}
        onChange={setTab}
        outgoingCount={0}
        dmsUnread={0}
      />
      <PassiveLinkedInPanel tab={tab} />
    </div>
  );
}

function PassiveLinkedInPanel({ tab }: { tab: LinkedInTabKey }) {
  const title =
    tab === "campaign"
      ? "Start Campaign"
      : tab === "outgoing"
        ? "Current Outgoing"
        : "DMs";
  return (
    <section className="px-7 py-6">
      <div className="border-2 border-ink bg-surface shadow-brut px-5 py-4">
        <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-ink">
          {title}
        </h2>
        <p className="mt-2 max-w-2xl font-mono text-xs uppercase tracking-wider text-ink-mute">
          LinkedIn surfaces are passive in this run. No LinkedIn API, browser,
          scrape, login, invite, DM, withdraw, or profile request is started
          from this page mount.
        </p>
      </div>
    </section>
  );
}
