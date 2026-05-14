"use client";

import * as React from "react";
import { Button, Textarea } from "@/components/ui/primitives";

export function LinkedInHeaderActions({ threadCount }: { threadCount: number }) {
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);

  function saveDraft() {
    if (!draft.trim()) {
      setNotice("Write a draft before saving.");
      return;
    }
    try {
      const key = "openclaw.linkedin.dm-drafts";
      const raw = window.localStorage.getItem(key);
      const rows = raw ? (JSON.parse(raw) as unknown[]) : [];
      rows.unshift({ body: draft.trim(), createdAt: new Date().toISOString() });
      window.localStorage.setItem(key, JSON.stringify(rows.slice(0, 25)));
      setDraft("");
      setNotice("LinkedIn DM draft saved locally. Nothing was sent.");
    } catch (err) {
      setNotice(`Draft save failed: ${(err as Error).message}`);
    }
  }

  return (
    <>
      <Button variant="primary" size="sm" onClick={() => setOpen((v) => !v)}>
        + DM
      </Button>
      {open ? (
        <div className="fixed right-7 top-28 z-40 w-[min(420px,calc(100vw-2rem))] border-2 border-ink bg-surface shadow-brut">
          <div className="border-b-2 border-ink px-4 py-2 font-mono text-xs font-bold uppercase tracking-wider text-ink">
            LinkedIn DM draft
          </div>
          <div className="p-4">
            <div className="mb-2 font-mono text-xs text-ink-soft">
              {threadCount > 0
                ? "Select a thread from the live inbox, then use campaign sender for real outreach."
                : "No live LinkedIn thread is selected. This panel saves a local draft only."}
            </div>
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={4}
              placeholder="Draft a DM without sending it"
              aria-label="LinkedIn DM draft"
            />
            {notice ? (
              <div className="mt-2 font-mono text-xs text-ink-soft">{notice}</div>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                Close
              </Button>
              <Button size="sm" variant="primary" onClick={saveDraft}>
                Save local draft
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
