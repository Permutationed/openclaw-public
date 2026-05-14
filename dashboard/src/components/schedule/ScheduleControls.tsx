"use client";

import * as React from "react";
import { Button } from "@/components/ui/primitives";
import { ActionRunModal } from "@/components/ActionRunModal";

/**
 * previously stored `view` locally and never emitted it,
 * so the toggle did nothing. The schedule page renders this control
 * + the data view in separate components; lift the state via URL
 * search params so the data view can respond. Defaults to "week".
 */
export function ScheduleControls() {
  const [modalOpen, setModalOpen] = React.useState(false);
  const [view, setView] = React.useState<"week" | "agents">(() => {
    if (typeof window === "undefined") return "week";
    const params = new URLSearchParams(window.location.search);
    return params.get("view") === "agents" ? "agents" : "week";
  });

  const apply = React.useCallback((next: "week" | "agents") => {
    setView(next);
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("view", next);
    window.history.replaceState({}, "", url.toString());
    // Notify any listening data view in the same page.
    window.dispatchEvent(new CustomEvent("openclaw:schedule-view", { detail: next }));
  }, []);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={view === "week" ? "primary" : "ghost"} size="sm" onClick={() => apply("week")}>
          Week
        </Button>
        <Button variant={view === "agents" ? "primary" : "ghost"} size="sm" onClick={() => apply("agents")}>
          All agents
        </Button>
        <Button variant="primary" size="sm" onClick={() => setModalOpen(true)}>
          + Schedule run
        </Button>
      </div>
      <ActionRunModal open={modalOpen} onClose={() => setModalOpen(false)} actionType="cron" />
    </>
  );
}
