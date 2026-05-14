"use client";
import * as React from "react";
import { Button } from "@/components/ui/primitives";

/** Catalog of every audit kind the dashboard emits. Phase 8 inventory. */
export const AUDIT_KINDS = [
  "email.notify",
  "email.queue",
  "email.ui",
  "email.ai_draft",
  "lead.send",
  "lead.discard",
  "lead.mute_add",
  "lead.sweep",
  "x.postiz_post",
  "x.browser_post",
  "x.reply",
  "li.connect",
  "li.acceptance_poll",
  "li.replies_sweep",
  "li.digest_sent",
  "li.dm",
  "li.post",
  "perm.detected",
  "perm.auto-allow",
  "perm.user-allow",
  "perm.user-deny",
  "perm.timeout-deny",
  "perm.anomaly-brake-tripped",
  "voice.huddle_join",
  "voice.willow_cmd",
] as const;

/**
 * previously the filter buttons + dropdown only set
 * "explanatory notices" and never actually filtered the audit view.
 * Wire selected filter values into URL search params so the Audit page
 * (server component) re-renders with the filtered query, AND emit a
 * client event so any listening client view refreshes too.
 */
export function AuditFilters() {
  const [kindFilter, setKindFilter] = React.useState<string>("");
  const [actorFilter, setActorFilter] = React.useState<string>("");

  // Hydrate from URL on first render.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    setKindFilter(params.get("kind") ?? "");
    setActorFilter(params.get("actor") ?? "");
  }, []);

  const apply = React.useCallback((next: { kind?: string; actor?: string }) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (next.kind !== undefined) {
      if (next.kind) url.searchParams.set("kind", next.kind);
      else url.searchParams.delete("kind");
    }
    if (next.actor !== undefined) {
      if (next.actor) url.searchParams.set("actor", next.actor);
      else url.searchParams.delete("actor");
    }
    // Use replace so back-button doesn't fill with filter changes.
    window.history.replaceState({}, "", url.toString());
    window.dispatchEvent(new CustomEvent("openclaw:audit-filter", {
      detail: {
        kind: url.searchParams.get("kind") ?? "",
        actor: url.searchParams.get("actor") ?? "",
      },
    }));
  }, []);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        data-testid="audit-actor-filter"
        aria-label="Filter audit events by actor"
        value={actorFilter}
        onChange={(e) => {
          setActorFilter(e.target.value);
          apply({ actor: e.target.value });
        }}
        className="border-2 border-ink bg-surface px-2 py-1 font-mono text-[11px]"
      >
        <option value="">All actors</option>
        <option value="claw">claw</option>
        <option value="user">user</option>
        <option value="cron">cron</option>
        <option value="system">system</option>
      </select>
      <select
        data-testid="audit-kind-filter"
        aria-label="Filter audit events by kind"
        value={kindFilter}
        onChange={(e) => {
          setKindFilter(e.target.value);
          apply({ kind: e.target.value });
        }}
        className="border-2 border-ink bg-surface px-2 py-1 font-mono text-[11px]"
      >
        <option value="">All kinds</option>
        {AUDIT_KINDS.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </select>
      <a href="/api/audit/export" download="audit.jsonl">
        <Button variant="ghost" size="sm">Export .jsonl</Button>
      </a>
      {(kindFilter || actorFilter) ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setKindFilter("");
            setActorFilter("");
            apply({ kind: "", actor: "" });
          }}
        >
          Clear filters
        </Button>
      ) : null}
    </div>
  );
}
