"use client";
import * as React from "react";
import { Button } from "@/components/ui/primitives";

export interface BulkActionBarProps {
  selectedCount: number;
  hotCount: number;
  busy: boolean;
  onQueue: () => void;
  onClear: () => void;
}

export function BulkActionBar({
  selectedCount,
  hotCount,
  busy,
  onQueue,
  onClear,
}: BulkActionBarProps) {
  return (
    <div
      className="border-2 border-ink bg-accent text-accent-fg shadow-brut px-4 py-2.5 flex items-center justify-between font-mono text-xs font-bold uppercase tracking-wider"
      data-bulk-action-bar
    >
      <div>
        {selectedCount} selected
        {hotCount > 0 ? (
          <span className="font-normal"> · {hotCount} hot lead{hotCount === 1 ? "" : "s"}</span>
        ) : null}
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={onClear}
          disabled={busy}
          className="border-ink"
        >
          Clear
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={onQueue}
          disabled={busy}
          aria-busy={busy}
          className="border-ink"
          data-add-to-queue
        >
          {busy ? "Queuing…" : "Add to follow-up queue"}
        </Button>
      </div>
    </div>
  );
}
