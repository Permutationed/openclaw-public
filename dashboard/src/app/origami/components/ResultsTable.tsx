"use client";

import * as React from "react";
import { ScrollArea } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { safeExternalHref } from "@/components/safe-href";
import type { Company, Person } from "@/lib/origami/types";
import type { StreamState } from "../hooks/useOrigamiStream";

// B#8: never bind a scraped/AI-emitted URL into an anchor href without
// scheme + host validation. React does NOT block javascript: URLs.
const LINKEDIN_HOSTS = ["linkedin.com"] as const;

const COLS = [
  { key: "fitScore", label: "Score", w: "w-16" },
  { key: "name", label: "Name", w: "min-w-[160px]" },
  { key: "title", label: "Title", w: "min-w-[200px]" },
  { key: "company", label: "Company", w: "min-w-[140px]" },
  { key: "email", label: "Verified Email", w: "min-w-[220px]" },
  { key: "linkedin", label: "LinkedIn", w: "min-w-[120px]" },
  { key: "activity", label: "Activity", w: "min-w-[140px]" },
  { key: "verified", label: "Verified", w: "w-24" },
  { key: "trust", label: "Trust", w: "w-16" },
] as const;

interface RowVm {
  person: Person;
  company: Company | undefined;
  redFlags: string[];
}

export function ResultsTable({ state, showQuarantined }: { state: StreamState; showQuarantined: boolean }) {
  const companiesById = React.useMemo(() => {
    const m = new Map<string, Company>();
    for (const c of state.companies) m.set(c.id, c);
    return m;
  }, [state.companies]);

  const rows = React.useMemo<RowVm[]>(() => {
    const filtered = state.people.filter((p) => showQuarantined || p.verified);
    const sorted = filtered.slice().sort((a, b) => {
      // Verified first, then descending fit score, then name.
      if (a.verified !== b.verified) return a.verified ? -1 : 1;
      const fa = a.fitScore ?? -1;
      const fb = b.fitScore ?? -1;
      if (fa !== fb) return fb - fa;
      return (a.lastName ?? "").localeCompare(b.lastName ?? "");
    });
    return sorted.map((p) => ({
      person: p,
      company: companiesById.get(p.companyId),
      redFlags: parseRedFlags(p.auditRedFlagsJson),
    }));
  }, [state.people, companiesById, showQuarantined]);

  if (rows.length === 0) {
    return <div className="px-6 py-8 font-mono text-xs text-ink-mute">No leads yet — run a prompt above.</div>;
  }

  return (
    <ScrollArea className="h-full">
      <table className="w-full font-mono text-xs">
        <thead className="sticky top-0 bg-surface-2 z-10">
          <tr>
            {COLS.map((c) => (
              <th key={c.key} className={cn("text-left px-3 py-2 uppercase tracking-wider text-ink-mute font-bold border-b-2 border-ink", c.w)}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ person, company, redFlags }) => (
            <tr
              key={person.id}
              className={cn(
                "border-b border-ink/10",
                person.verified ? "bg-surface" : "bg-warn/10",
              )}
              title={redFlags.length ? `Red flags:\n• ${redFlags.join("\n• ")}` : undefined}
            >
              <td className="px-3 py-2 tabular-nums">{person.fitScore ?? "—"}</td>
              <td className="px-3 py-2">
                {[person.firstName, person.lastName].filter(Boolean).join(" ") || "—"}
              </td>
              <td className="px-3 py-2 truncate max-w-[260px]">{person.title ?? "—"}</td>
              <td className="px-3 py-2">
                {company?.name ?? "—"}
                {company?.domain ? <span className="text-ink-mute"> ({company.domain})</span> : null}
              </td>
              <td className="px-3 py-2">
                <div data-testid="origami-verified-email" className={person.email ? "text-ink" : "text-ink-mute"}>
                  {person.email ?? "—"}
                </div>
                {!person.email && person.emailCandidate ? (
                  <div className="mt-1 text-[10px] leading-tight text-ink-mute">
                    <span className="uppercase">Candidate</span>{" "}
                    <span>{person.emailCandidate}</span>
                  </div>
                ) : null}
                {person.emailVerificationProvider ? (
                  <div className="mt-1 text-[10px] leading-tight text-ink-mute">
                    <span className="uppercase">Evidence</span>{" "}
                    <span>{person.emailVerificationProvider}</span>
                  </div>
                ) : null}
              </td>
              <td className="px-3 py-2">
                {(() => {
                  const safe = safeExternalHref(person.linkedinUrl, LINKEDIN_HOSTS);
                  if (safe) {
                    return (
                      <a href={safe} target="_blank" rel="noreferrer" className="underline">
                        Open
                      </a>
                    );
                  }
                  return person.linkedinUrl ? (
                    <span data-linkedin-blocked className="text-warn" title="URL rejected by allowlist">
                      {person.linkedinUrl}
                    </span>
                  ) : (
                    <span className="text-ink-mute">—</span>
                  );
                })()}
              </td>
              <td className="px-3 py-2 text-ink-mute">{person.linkedinActivity ?? "—"}</td>
              <td className="px-3 py-2">
                {person.verified ? <span className="text-ok">verified</span> : <span className="text-warn">quarantined</span>}
              </td>
              <td className="px-3 py-2 tabular-nums">{person.auditTrust ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

function parseRedFlags(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
