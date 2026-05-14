import type { GranolaTranscript } from "@/lib/granola/local-db";
import { readTranscriptsSince } from "@/lib/granola/local-db";
import type { LeadsPeopleDb } from "../db";
import {
  mergeSourceItems,
  type ExtractedPerson,
  type ExtractFn,
  type MergeStats,
  type SourceItem,
} from "../qwen-merge";

/**
 * Granola source.
 *
 * Reads the local Granola cache (already wired in @/lib/granola/local-db) and
 * adapts each transcript to the source-agnostic shape. v1 extraction is
 * NAIVE — Granola already gives us a `participants` array with names + (often)
 * emails, so we lift those directly. A Qwen-backed deep extractor that pulls
 * mentions from the transcript body is reserved for v2 once the v1 loop has
 * proven stable on real data.
 *
 * Out-of-scope guards:
 *   - Participants without an email are dropped (no domain → no company).
 *     The user can backfill names+companies via Qwen synthesis later.
 *   - The user's own email addresses (`ownEmails`) are filtered so Josh
 *     doesn't appear in his own CRM.
 */

const PARTICIPANT_EMAIL_RE = /<\s*([^<>\s@]+@[^<>\s]+)\s*>/;

interface ParsedParticipant {
  name: string;
  email?: string;
}

function parseParticipant(raw: string): ParsedParticipant {
  const m = raw.match(PARTICIPANT_EMAIL_RE);
  if (m) {
    const email = m[1].toLowerCase().trim();
    const name = raw.replace(PARTICIPANT_EMAIL_RE, "").trim();
    return { name: name || email, email };
  }
  // Bare email like "maya@x.com" with no angle brackets.
  if (/@/.test(raw) && !/\s/.test(raw)) {
    const email = raw.toLowerCase().trim();
    return { name: email, email };
  }
  return { name: raw.trim(), email: undefined };
}

export function granolaTranscriptToSourceItem(
  t: GranolaTranscript,
): SourceItem {
  const at = Math.floor(Date.parse(t.startedAt) / 1000);
  const text = `${t.title}\n\n${t.attendeeNotes ?? ""}\n\n${t.text}`.trim();
  // BUG_AUDIT #102 (P2): use the structured participants list when
  // available — it preserves the email field that the leads-people
  // extractor needs. Fall back to parsing the legacy display-name list
  // only when `participantsDetailed` is empty (older callers / fixtures).
  const participants = (t.participantsDetailed ?? []).length > 0
    ? (t.participantsDetailed ?? []).map((p) => ({
        name: p.name || (p.email ?? ""),
        email: p.email,
      }))
    : t.participants.map(parseParticipant);
  return {
    sourceKind: "granola",
    sourceRef: t.id,
    at: Number.isFinite(at) ? at : 0,
    text,
    participants,
  };
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

export function extractPeopleFromGranolaItem(
  item: SourceItem,
  opts: { ownEmails?: string[] } = {},
): ExtractedPerson[] {
  const ownSet = new Set(
    (opts.ownEmails ?? []).map((e) => e.toLowerCase().trim()),
  );
  const out: ExtractedPerson[] = [];
  for (const p of item.participants) {
    if (!p.email) continue;
    if (ownSet.has(p.email)) continue;
    const domain = domainOf(p.email);
    if (!domain) continue;
    out.push({
      name: p.name || p.email,
      email: p.email,
      companyDomain: domain,
      confidence: 0.8,
    });
  }
  return out;
}

/**
 * Sync newly-modified Granola transcripts since the last watermark. Returns
 * merge stats. Read-batched implicitly by the watermark.
 */
export async function runGranolaSync(
  peopleDb: LeadsPeopleDb,
  opts: { ownEmails?: string[] } = {},
): Promise<MergeStats> {
  const since = peopleDb.getWatermark("granola") ?? 0;
  const sinceIso = new Date(since * 1000).toISOString();
  const transcripts = await readTranscriptsSince(sinceIso);

  // Drop the boundary item that exactly matches `since` to keep idempotency
  // — readTranscriptsSince includes >= since, our watermark contract is "at
  // > since".
  const fresh = transcripts.filter((t) => {
    const at = Math.floor(Date.parse(t.startedAt) / 1000);
    return at > since;
  });

  const items = fresh.map(granolaTranscriptToSourceItem);
  const extract: ExtractFn = async (item) =>
    extractPeopleFromGranolaItem(item, opts);
  return mergeSourceItems(peopleDb, items, extract);
}
