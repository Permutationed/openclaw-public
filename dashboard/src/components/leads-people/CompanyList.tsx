"use client";
import * as React from "react";
import { cn } from "@/lib/utils";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import type { UICompanyListItem } from "./types";

export interface CompanyListProps {
  companies: UICompanyListItem[];
  activeId: string | null;
  onSelect(id: string): void;
  query: string;
  onQueryChange(q: string): void;
}

export function CompanyList({
  companies,
  activeId,
  onSelect,
  query,
  onQueryChange,
}: CompanyListProps) {
  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return companies;
    return companies.filter(
      (c) =>
        c.name?.toLowerCase().includes(q) ||
        c.domain.toLowerCase().includes(q) ||
        (c.category ?? "").toLowerCase().includes(q),
    );
  }, [companies, query]);

  return (
    <Panel className="flex flex-col">
      <PanelHeader title={`Companies · ${companies.length}`} />
      <div className="border-b-2 border-ink p-3">
        {/* BUG_AUDIT #087 — explicit programmatic label for screen readers
            and assistive tech; the placeholder is not announced reliably. */}
        <input
          type="search"
          aria-label="Search companies"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="search company or domain…"
          className="w-full border-2 border-ink bg-surface-2 px-2 py-1.5 font-mono text-xs text-ink placeholder:text-ink-mute focus:outline-2 focus:outline-ink focus:outline-offset-2"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="p-6 text-center font-mono text-xs text-ink-mute">
          {companies.length === 0 ? "no companies tracked yet" : "no matches"}
        </div>
      ) : (
        <ul className="flex flex-col">
          {filtered.map((c) => {
            const isActive = c.id === activeId;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => onSelect(c.id)}
                  className={cn(
                    "flex w-full items-center justify-between gap-3 border-b-2 border-ink px-4 py-3 text-left transition-colors",
                    isActive
                      ? "bg-accent text-accent-fg"
                      : "bg-surface text-ink hover:bg-surface-2",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-bold tracking-tight">
                      {c.name || c.domain}
                    </div>
                    <div
                      className={cn(
                        "mt-0.5 truncate font-mono text-[10px] font-semibold uppercase tracking-[0.08em]",
                        isActive ? "text-accent-fg/85" : "text-ink-mute",
                      )}
                    >
                      {c.domain}
                      {c.category ? ` · ${c.category}` : ""}
                      {c.stage ? ` · ${c.stage}` : ""}
                    </div>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 border-2 px-2 py-0.5 font-mono text-[11px] font-bold tabular-nums",
                      isActive
                        ? "border-accent-fg text-accent-fg"
                        : "border-ink text-ink",
                    )}
                  >
                    {c.personCount}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
