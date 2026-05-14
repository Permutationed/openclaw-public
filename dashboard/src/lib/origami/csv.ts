// CSV export — schema MUST match Origami's exactly so the operator can drop our
// exports into the same downstream workflow.
//
//   Fit Score, First Name, Last Name, Title, Company, Company Domain,
//   LinkedIn URL, Location, LinkedIn Verified, Person Fit Check,
//   Company Fit Check, Email, LinkedIn Activity

import type { Company, Person } from "./types";

export const ORIGAMI_CSV_HEADERS = [
  "Fit Score",
  "First Name",
  "Last Name",
  "Title",
  "Company",
  "Company Domain",
  "LinkedIn URL",
  "Location",
  "LinkedIn Verified",
  "Person Fit Check",
  "Company Fit Check",
  "Email",
  "LinkedIn Activity",
] as const;

export interface ExportInput {
  people: Person[];
  companiesById: Map<string, Company>;
  /** When false, only verified rows export. */
  includeQuarantined?: boolean;
}

export function buildOrigamiCsv(input: ExportInput): string {
  const rows = input.people
    .filter((p) => input.includeQuarantined || p.verified)
    .map((p) => {
      const co = input.companiesById.get(p.companyId);
      return [
        p.fitScore == null ? "" : String(p.fitScore),
        p.firstName ?? "",
        p.lastName ?? "",
        p.title ?? "",
        co?.name ?? "",
        co?.domain ?? "",
        p.linkedinUrl ?? "",
        p.location ?? "",
        p.crossVerified ? "true" : p.crossVerifyOutcome ? "false" : "",
        p.auditVerdict === "verified" ? "true" : p.auditVerdict === "unverified" ? "false" : "",
        co?.domainVerified ? "true" : co?.domainVerifyStatus !== null && co?.domainVerifyStatus !== undefined ? "false" : "",
        p.emailStatus === "verified" ? p.email ?? "" : "",
        p.linkedinActivity ?? "",
      ];
    });

  const lines = [
    ORIGAMI_CSV_HEADERS.join(","),
    ...rows.map((cells) => cells.map(csvEscape).join(",")),
  ];
  return lines.join("\n") + "\n";
}

function csvEscape(s: string): string {
  if (s == null) return "";
  // A2.13: Prefix cells starting with formula-trigger characters with a
  // single quote to prevent formula injection in downstream spreadsheets.
  let safe = s;
  if (/^[=+\-@\t\r]/.test(safe)) {
    safe = "'" + safe;
  }
  // Quote if contains comma, quote, newline, or carriage return.
  if (/[",\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}
