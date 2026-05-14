"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import { cn } from "@/lib/utils";
import { provenanceFor, timeAgo } from "./format";
import type { UIFieldSource, UIPerson } from "./types";

export interface PersonCardProps {
  person: UIPerson;
  fieldSources: UIFieldSource[];
}

interface FieldRowProps {
  k: string;
  children: React.ReactNode;
  source?: string | null;
}

function FieldRow({ k, children, source }: FieldRowProps) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-2 border-t border-border-soft py-1.5 first-of-type:border-t-0 first-of-type:pt-0">
      <div className="pt-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-mute">
        {k}
      </div>
      <div className="font-mono text-xs leading-5 text-ink">
        {children}
        {source ? (
          <span className="ml-1 font-mono text-[10px] text-ink-mute">
            · {source}
          </span>
        ) : null}
      </div>
    </div>
  );
}

const DEAL_ROLE_LABEL: Record<string, string> = {
  "decision-maker": "DECISION-MAKER",
  champion: "CHAMPION",
  "econ-buyer": "ECON BUYER",
  blocker: "BLOCKER",
  user: "USER",
  unknown: "UNKNOWN",
};

export function PersonCard({ person, fieldSources }: PersonCardProps) {
  const sourceFor = (field: string) => provenanceFor(fieldSources, field);
  const hasContact =
    person.emails.length > 0 ||
    person.phones.length > 0 ||
    person.linkedin ||
    person.twitter ||
    person.location;

  return (
    <div className="border-2 border-ink bg-surface p-4 shadow-brut">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-base font-extrabold leading-tight tracking-tight">
            {person.name}
          </div>
          {person.title ? (
            <div className="mt-0.5 truncate text-sm text-ink-soft">
              {person.title}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          {person.dealRole ? (
            <Pill variant="accent">
              {DEAL_ROLE_LABEL[person.dealRole] ?? person.dealRole.toUpperCase()}
            </Pill>
          ) : null}
          {person.lastTouchAt ? (
            <Pill>last touch · {timeAgo(person.lastTouchAt)}</Pill>
          ) : null}
        </div>
      </div>

      {hasContact ? (
        <div
          className={cn(
            "border-t-2 border-ink pt-3",
            "text-ink",
          )}
        >
          {person.emails.length > 0 ? (
            <FieldRow k="Emails" source={sourceFor("emails")}>
              <ul className="space-y-0.5">
                {person.emails.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </FieldRow>
          ) : null}
          {person.phones.length > 0 ? (
            <FieldRow k="Phones" source={sourceFor("phones")}>
              <ul className="space-y-0.5">
                {person.phones.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </FieldRow>
          ) : null}
          {person.linkedin ? (
            <FieldRow k="LinkedIn" source={sourceFor("linkedin")}>
              {person.linkedin}
            </FieldRow>
          ) : null}
          {person.twitter ? (
            <FieldRow k="Twitter / X" source={sourceFor("twitter")}>
              {person.twitter}
            </FieldRow>
          ) : null}
          {person.location ? (
            <FieldRow k="Location" source={sourceFor("location")}>
              {person.location}
            </FieldRow>
          ) : null}
        </div>
      ) : null}

      {person.dealStage || person.notesMd ? (
        <div className="mt-3 border-t-2 border-ink pt-3">
          {person.dealStage ? (
            <FieldRow k="Stage">{person.dealStage}</FieldRow>
          ) : null}
          {person.notesMd ? (
            <FieldRow k="Notes" source="qwen">
              <span className="whitespace-pre-wrap">{person.notesMd}</span>
            </FieldRow>
          ) : null}
        </div>
      ) : null}

      {person.tags.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-1.5 border-t-2 border-ink pt-3">
          {person.tags.map((t) => (
            <Pill key={t}>{t}</Pill>
          ))}
        </div>
      ) : null}
    </div>
  );
}
