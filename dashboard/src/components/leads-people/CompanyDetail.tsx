"use client";
import * as React from "react";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Pill } from "@/components/ui/Pill";
import { PersonCard } from "./PersonCard";
import { RecentChanges } from "./RecentChanges";
import { timeAgo } from "./format";
import type {
  UICompany,
  UIFieldSource,
  UIPerson,
  UIProfileChange,
} from "./types";

export interface CompanyDetailProps {
  company: UICompany;
  people: UIPerson[];
  /** field-sources keyed by personId, populated lazily as people are fetched. */
  fieldSourcesByPerson: Record<string, UIFieldSource[]>;
  changes: UIProfileChange[];
  changesLoading?: boolean;
}

const CATEGORY_VARIANT: Record<string, "info" | "warn" | "ok" | "accent" | "default"> = {
  biotech: "info",
  investor: "warn",
  partner: "ok",
};

export function CompanyDetail({
  company,
  people,
  fieldSourcesByPerson,
  changes,
  changesLoading,
}: CompanyDetailProps) {
  const personNames = React.useMemo(() => {
    const m: Record<string, string> = {};
    for (const p of people) m[p.id] = p.name;
    return m;
  }, [people]);

  const lastSyncLabel = company.lastSyncedAt
    ? `synced ${timeAgo(company.lastSyncedAt)}`
    : null;

  return (
    <Panel className="flex flex-col">
      <PanelHeader
        title={`${company.name || company.domain} · ${people.length} contact${
          people.length === 1 ? "" : "s"
        }`}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            {company.category ? (
              <Pill
                variant={
                  CATEGORY_VARIANT[company.category] ?? "default"
                }
              >
                {company.category.toUpperCase()}
              </Pill>
            ) : null}
            {company.stage ? <Pill variant="warn">{company.stage}</Pill> : null}
            {lastSyncLabel ? <Pill>{lastSyncLabel}</Pill> : null}
          </div>
        }
      />

      <div className="border-b-2 border-ink p-5">
        <h2 className="text-2xl font-extrabold leading-tight tracking-tight">
          {company.name || company.domain}
        </h2>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Pill>domain · {company.domain}</Pill>
          {company.hq ? <Pill>HQ · {company.hq}</Pill> : null}
          {company.headcount ? (
            <Pill>~{company.headcount.toLocaleString()} employees</Pill>
          ) : null}
        </div>
      </div>

      {people.length === 0 ? (
        <div className="p-8 text-center font-mono text-xs text-ink-mute">
          no contacts tracked at this company yet
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 p-4 lg:grid-cols-2">
          {people.map((p) => (
            <PersonCard
              key={p.id}
              person={p}
              fieldSources={fieldSourcesByPerson[p.id] ?? []}
            />
          ))}
        </div>
      )}

      <RecentChanges
        changes={changes}
        personNames={personNames}
        loading={changesLoading}
      />
    </Panel>
  );
}
