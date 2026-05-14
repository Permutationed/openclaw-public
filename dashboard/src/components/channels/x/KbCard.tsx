"use client";

import { useState } from "react";
import { Pill } from "@/components/ui/Pill";
import type { KbEntry } from "@/lib/x-likes/types";

interface KbCardProps {
  entry: KbEntry;
  onChanged: () => void;
}

export function KbCard({ entry, onChanged }: KbCardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isExcluded = entry.status === "excluded";

  async function toggleStatus() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const action = isExcluded ? "reinclude" : "exclude";
      const res = await fetch("/api/x-likes/kb", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, id: entry.id }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!data.ok) {
        setError(data.error ?? "kb action failed");
        return;
      }
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="kb-card"
      className={`flex flex-col gap-2 border-2 border-ink bg-surface-2 p-3 ${
        isExcluded ? "opacity-50" : ""
      }`}
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[11px] font-bold text-ink-soft">
          @{entry.authorHandle}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {entry.source === "manual" && <Pill variant="info">manual</Pill>}
          {isExcluded && <Pill variant="warn">excluded</Pill>}
          <button
            type="button"
            data-testid="kb-status-toggle"
            disabled={busy}
            onClick={toggleStatus}
            className="cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={
              isExcluded ? "Re-include in corpus" : "Exclude from corpus"
            }
            title={
              isExcluded ? "Click to re-include in corpus" : "Click to exclude"
            }
          >
            <Pill variant={isExcluded ? "default" : "ok"}>
              {isExcluded ? "excluded" : "included"}
            </Pill>
          </button>
        </div>
      </div>
      <div className="whitespace-pre-wrap break-words font-mono text-xs text-ink">
        {entry.text}
      </div>
      {error && (
        <div className="font-mono text-[11px] text-err">{error}</div>
      )}
    </div>
  );
}
