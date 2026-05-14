import type { LeadRow } from "@/lib/leads/types";
import type { LeadsDb } from "@/lib/leads/db";
import type { LeadsPeopleDb } from "../db";
import {
  mergeSourceItems,
  type ExtractedPerson,
  type ExtractFn,
  type MergeStats,
  type SourceItem,
} from "../qwen-merge";

/**
 * Email source adapter.
 *
 * Reads from the existing `leads` table (post-classification, post-enrichment)
 * and adapts each row into the source-agnostic shape consumed by mergeSourceItems.
 *
 * v1 extraction is deliberately NAIVE — no Qwen call per email. The classifier
 * + Hunter enrichment have already done the LLM heavy lifting; we just shape
 * the structured fields and bolt on a regex-based signature parser for phone
 * and title. Qwen merge is reserved for unstructured sources (Granola,
 * voice transcripts) where a true LLM extraction is necessary.
 */

const IN_SCOPE_CATEGORIES: ReadonlySet<LeadRow["category"]> = new Set<
  LeadRow["category"]
>(["biotech", "investor", "customer-reply"]);

export function isInScope(category: LeadRow["category"]): boolean {
  return IN_SCOPE_CATEGORIES.has(category);
}

export function leadToSourceItem(lead: LeadRow): SourceItem {
  const at = Math.floor(Date.parse(lead.receivedAt) / 1000);
  // Subject + body gives the extractor enough context if we ever upgrade to
  // a Qwen-backed extractor without changing the source shape.
  const text = `${lead.subject}\n\n${lead.bodyText}`;
  return {
    sourceKind: "email",
    sourceRef: lead.outlookMessageId,
    at: Number.isFinite(at) ? at : 0,
    text,
    participants: [
      { name: lead.fromName, email: lead.fromEmail },
      ...lead.toEmails.map((email) => ({ email })),
    ],
  };
}

const PHONE_RE = /(\+?\d[\d\s\-().]{8,}\d)/;
const SIG_SEPARATORS = /\n[-–—_=]{1,4}\s*\n/;

interface SigParse {
  title?: string;
  phone?: string;
}

/**
 * Pull the signature block (anything after a `--` / `—` / `___` separator,
 * or the last 6 non-empty lines as a fallback) and pick out the line that
 * looks like a job title and the first phone-like token.
 */
function parseSignature(body: string, senderName: string): SigParse {
  if (!body) return {};
  const parts = body.split(SIG_SEPARATORS);
  const sigBlock = parts.length > 1 ? parts[parts.length - 1] : body;
  const lines = sigBlock
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 8);

  let phone: string | undefined;
  for (const line of lines) {
    const m = line.match(PHONE_RE);
    if (m) {
      // Reject all-digit runs that look like dates / case numbers (10+ digits
      // with no spacing or punctuation are usually not phones in a sig).
      const digits = m[1].replace(/\D/g, "");
      if (digits.length >= 7 && digits.length <= 15) {
        phone = m[1].trim();
        break;
      }
    }
  }

  // Title heuristic: the line directly after the sender name, when present.
  // Skip lines that are just an email address, phone, or URL.
  let title: string | undefined;
  const senderIdx = lines.findIndex((l) =>
    l.toLowerCase().includes(senderName.toLowerCase().split(" ").slice(-1)[0] ?? ""),
  );
  if (senderIdx >= 0 && senderIdx + 1 < lines.length) {
    const candidate = lines[senderIdx + 1];
    const looksLikeContact =
      /@/.test(candidate) || /^https?:/.test(candidate) || PHONE_RE.test(candidate);
    if (!looksLikeContact && candidate.length <= 80) {
      title = candidate;
    }
  }
  return { title, phone };
}

interface EnrichmentShape {
  organization?: string;
}

function readEnrichment(raw: string | null): EnrichmentShape {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as EnrichmentShape;
  } catch {
    /* ignore */
  }
  return {};
}

export function extractPeopleFromEmailItem(
  _item: SourceItem,
  lead: LeadRow,
): ExtractedPerson[] {
  if (!lead.fromEmail || !lead.fromDomain) return [];
  const sig = parseSignature(lead.bodyText, lead.fromName);
  const enrichment = readEnrichment(lead.enrichmentJson);

  return [
    {
      name: lead.fromName || lead.fromEmail,
      email: lead.fromEmail,
      phone: sig.phone,
      title: sig.title,
      companyName: enrichment.organization,
      companyDomain: lead.fromDomain,
      confidence: 0.85,
    },
  ];
}

/**
 * Pull new in-scope leads since the last watermark, adapt them, and run them
 * through mergeSourceItems. Returns the merge stats so the caller can report
 * sweep progress.
 *
 * BUG_AUDIT #023 (P1): pre-fix this loaded the latest 500 leads and
 * filtered IN MEMORY by the watermark, so any in-scope rows older than
 * the 500 newest were never processed before the watermark advanced
 * past them. Now we drive paging at the SQL layer via
 * `LeadsDb.listLeadsAfter` so the caller exhausts the eligible backlog
 * (up to a hard cap) before mergeSourceItems advances the watermark.
 *
 * BUG_AUDIT #101 (P2): the watermark used to be a single global
 * "email" key — advancing past one inbox skipped older mail in any
 * other inbox. We now key the watermark by `(source_kind, target_inbox)`
 * via `peopleDb.getPartitionedWatermark` and advance each partition
 * independently. The legacy global watermark is honored as the floor on
 * first run so existing installs don't reprocess history.
 */
export async function runEmailSync(
  leadsDb: LeadsDb,
  peopleDb: LeadsPeopleDb,
  opts: { pageSize?: number; cap?: number } = {},
): Promise<MergeStats> {
  const legacy = peopleDb.getWatermark("email") ?? 0;
  // Read all in-scope leads strictly after the floor (legacy global
  // watermark). We then partition + filter per inbox using the per-
  // partition watermark so a fast inbox can't drag the slow inbox's
  // cursor forward.
  const floorIso =
    legacy > 0 ? new Date(legacy * 1000).toISOString() : null;
  const candidates = leadsDb.listLeadsAfter({
    sinceIso: floorIso,
    categories: ["biotech", "investor", "customer-reply"],
    pageSize: opts.pageSize ?? 500,
    cap: opts.cap ?? 10_000,
  });

  const totals: MergeStats = {
    processed: 0,
    personsCreated: 0,
    personsUpdated: 0,
    eventsRecorded: 0,
    changesLogged: 0,
  };

  // Group candidates by their target_inbox partition so each inbox
  // is filtered against its own watermark and merge-loop. Empty
  // target_inbox preserved as the legacy single-account partition.
  const byPartition = new Map<string, LeadRow[]>();
  for (const l of candidates) {
    const part = l.targetInbox ?? "";
    const arr = byPartition.get(part) ?? [];
    arr.push(l);
    byPartition.set(part, arr);
  }

  for (const [partition, leadsForPartition] of byPartition) {
    const partWatermark =
      peopleDb.getPartitionedWatermark("email", partition) ?? legacy;
    const inScope = leadsForPartition.filter((l) => {
      if (!isInScope(l.category)) return false;
      const at = Math.floor(Date.parse(l.receivedAt) / 1000);
      return Number.isFinite(at) && at > partWatermark;
    });
    if (inScope.length === 0) continue;

    const byRef = new Map<string, LeadRow>();
    for (const l of inScope) byRef.set(l.outlookMessageId, l);
    const items = inScope.map(leadToSourceItem);
    const extract: ExtractFn = async (item) => {
      const lead = byRef.get(item.sourceRef);
      return lead ? extractPeopleFromEmailItem(item, lead) : [];
    };
    const stats = await mergeSourceItems(peopleDb, items, extract);
    totals.processed += stats.processed;
    totals.personsCreated += stats.personsCreated;
    totals.personsUpdated += stats.personsUpdated;
    totals.eventsRecorded += stats.eventsRecorded;
    totals.changesLogged += stats.changesLogged;

    // mergeSourceItems advances the global "email" watermark; ALSO
    // advance the per-partition watermark to the highest at processed
    // for this inbox so the next sync only reads forward.
    const maxAt = inScope.reduce((max, l) => {
      const at = Math.floor(Date.parse(l.receivedAt) / 1000);
      return Number.isFinite(at) && at > max ? at : max;
    }, 0);
    if (maxAt > 0) {
      peopleDb.setPartitionedWatermark("email", partition, maxAt);
    }
  }

  return totals;
}
