import type { LeadsPeopleDb } from "./db";
import type { PersonRow, SourceKind } from "./types";

export interface SourceItem {
  sourceKind: SourceKind;
  sourceRef: string;
  /** Unix seconds (or any monotonically-increasing integer). */
  at: number;
  text: string;
  participants: { name?: string; email?: string }[];
}

export interface ExtractedPerson {
  name: string;
  email?: string;
  phone?: string;
  title?: string;
  linkedin?: string;
  twitter?: string;
  location?: string;
  /** Free-text company hint (display name). */
  companyName?: string;
  /** Domain Qwen pulled from email or asserted in transcript. */
  companyDomain?: string;
  evidenceQuote?: string;
  /** 0..1, defaults to 0.5 if unset. */
  confidence?: number;
}

export interface MergeStats {
  processed: number;
  personsCreated: number;
  personsUpdated: number;
  eventsRecorded: number;
  changesLogged: number;
}

export type ExtractFn = (item: SourceItem) => Promise<ExtractedPerson[]>;

const HUMAN_KIND_FOR_SOURCE: Record<SourceKind, string> = {
  email: "email",
  granola: "meeting",
  linkedin: "linkedin",
  voice: "voice",
  hunter: "qwen-update",
  qwen: "qwen-update",
};

function domainFromEmail(email: string | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at < 0 || at === email.length - 1) return null;
  return email.slice(at + 1).toLowerCase().trim();
}

/**
 * Pick the canonical domain for an extracted person. Prefer the asserted
 * companyDomain; fall back to the email domain. Return null when neither is
 * usable — the caller drops the person rather than create a "no-domain" row.
 */
function resolveDomain(p: ExtractedPerson): string | null {
  const explicit = p.companyDomain?.toLowerCase().trim();
  if (explicit) return explicit;
  return domainFromEmail(p.email);
}

interface FieldDiff {
  field: string;
  prev: string | null;
  next: string;
}

/**
 * Compare an extracted person to the stored row and return only the fields
 * that genuinely differ. Used to drive profile_change_log writes — we only
 * want one row per real human-meaningful change, not per re-observation.
 */
function diffPerson(existing: PersonRow, p: ExtractedPerson): FieldDiff[] {
  const diffs: FieldDiff[] = [];

  const scalars: Array<[
    keyof PersonRow,
    string | undefined | null,
    string,
  ]> = [
    ["title", p.title, "title"],
    ["linkedin", p.linkedin, "linkedin"],
    ["twitter", p.twitter, "twitter"],
    ["location", p.location, "location"],
  ];
  for (const [col, incoming, label] of scalars) {
    const next = (incoming ?? "").trim();
    if (!next) continue;
    const prev = ((existing[col] as string | null) ?? "").trim();
    if (prev !== next) diffs.push({ field: label, prev: prev || null, next });
  }

  if (p.email) {
    const next = p.email.toLowerCase().trim();
    if (!existing.emails.some((e) => e.toLowerCase() === next)) {
      diffs.push({ field: "emails", prev: null, next });
    }
  }
  if (p.phone) {
    const next = p.phone.trim();
    if (!existing.phones.includes(next)) {
      diffs.push({ field: "phones", prev: null, next });
    }
  }
  return diffs;
}

/**
 * Find a person within the same company. We prefer email-keyed identity
 * (precise) and fall back to name when a person has no email yet (e.g.
 * mentioned in a voice memo).
 *
 * BUG_AUDIT #022 (P1): pre-fix this method returned ANY person matched
 * by email even if the row belonged to a different company. The merge
 * loop then recorded the new event against `companyId` while leaving
 * the person's `companyId` pointing at the original company — i.e. the
 * person quietly straddled two companies. We now only treat email
 * matches inside the same company as identity hits; a cross-company
 * email collision falls through to name-based fuzzy match (typically
 * empty) which causes a NEW person row to be created under the right
 * company. An explicit cross-company merge stays a deliberate user
 * action handled outside this hot path.
 */
function findPerson(
  db: LeadsPeopleDb,
  p: ExtractedPerson,
  companyId: string,
): PersonRow | null {
  if (p.email) {
    const found = db.findPersonByEmail(p.email);
    if (found && found.companyId === companyId) return found;
    // Cross-company email match: do NOT silently merge. Fall through
    // so the company gets its own person row.
  }
  // Fuzzy name match within the same company. Lowercase + collapse whitespace
  // — covers "Dr. Maya Chen" vs "Maya Chen". For v1 we don't try harder than
  // that.
  const norm = (s: string) =>
    s.toLowerCase().replace(/^(dr|mr|mrs|ms|prof)\.?\s+/i, "").trim();
  const target = norm(p.name);
  if (!target) return null;
  for (const candidate of db.listPeopleForCompany(companyId)) {
    if (norm(candidate.name) === target) return candidate;
  }
  return null;
}

export async function mergeSourceItems(
  db: LeadsPeopleDb,
  items: SourceItem[],
  extract: ExtractFn,
): Promise<MergeStats> {
  const stats: MergeStats = {
    processed: 0,
    personsCreated: 0,
    personsUpdated: 0,
    eventsRecorded: 0,
    changesLogged: 0,
  };

  // Track latest at-timestamp per source kind so we can advance watermarks
  // once at the end. Mid-loop advance would skip items if a later iteration
  // throws.
  const latestAt = new Map<SourceKind, number>();

  for (const item of items) {
    const extracted = await extract(item);
    stats.processed += 1;

    for (const p of extracted) {
      const domain = resolveDomain(p);
      if (!domain) continue;

      const companyId = db.upsertCompany({
        domain,
        name: p.companyName ?? null,
      });

      const existing = findPerson(db, p, companyId);
      const isNew = !existing;
      const diffs = existing ? diffPerson(existing, p) : [];

      const personId = db.upsertPerson({
        id: existing?.id,
        companyId,
        name: p.name,
        title: p.title ?? null,
        emails: p.email ? [p.email] : [],
        phones: p.phone ? [p.phone] : [],
        linkedin: p.linkedin ?? null,
        twitter: p.twitter ?? null,
        location: p.location ?? null,
        lastTouchAt: item.at,
      });

      // Provenance: one row per non-empty extracted field, every time we see
      // it. Cheap, append-only, and feeds the per-field "· source" tags in
      // the UI. Re-observing the same value still tells us "Qwen confirmed
      // again at T", which is useful trust signal.
      const conf = p.confidence ?? 0.5;
      const recordSrc = (field: string, value: string) =>
        db.recordFieldSource({
          personId,
          field,
          value,
          sourceKind: item.sourceKind,
          sourceRef: item.sourceRef,
          confidence: conf,
          observedAt: item.at,
        });
      if (p.name) recordSrc("name", p.name);
      if (p.email) recordSrc("emails", p.email.toLowerCase().trim());
      if (p.phone) recordSrc("phones", p.phone.trim());
      if (p.title) recordSrc("title", p.title);
      if (p.linkedin) recordSrc("linkedin", p.linkedin);
      if (p.twitter) recordSrc("twitter", p.twitter);
      if (p.location) recordSrc("location", p.location);

      // BUG_AUDIT #140 (P3): explicit design decision — first-creation
      // changes are NOT logged to profile_change_log. The audit flagged
      // this for transparency; we keep the behavior because the
      // "Recent Changes" UI is for showing what Qwen *learned* over
      // time, not the initial dump for a brand new person. A creation
      // event is already represented in the timeline via
      // person_event (kind: email/meeting/etc.) and in
      // person_field_source provenance rows. Adding "null → X"
      // entries here would dilute the change feed with high-frequency
      // first-touch noise. Pinned by a regression test in
      // qwen-merge.test.ts (`first-creation does not log changes`).
      if (!isNew) {
        for (const d of diffs) {
          db.recordProfileChange({
            personId,
            companyId,
            field: d.field,
            prev: d.prev,
            next: d.next,
            sourceKind: item.sourceKind,
            sourceRef: item.sourceRef,
            at: item.at,
          });
          stats.changesLogged += 1;
        }
      }

      // Timeline event. UNIQUE(person_id, source_kind, source_ref) keeps
      // dupes out when the same item is re-processed.
      // BUG_AUDIT #139 (P3): only count when the INSERT actually wrote
      // a new row. INSERT OR IGNORE silently drops duplicates, and
      // counting blindly produced inflated stats on replays.
      const inserted = db.recordPersonEvent({
        personId,
        companyId,
        kind: HUMAN_KIND_FOR_SOURCE[item.sourceKind] as
          | "email"
          | "meeting"
          | "linkedin"
          | "voice"
          | "qwen-update",
        summary: item.text.length > 120 ? item.text.slice(0, 120) + "…" : item.text,
        sourceKind: item.sourceKind,
        sourceRef: item.sourceRef,
        at: item.at,
      });
      if (inserted) stats.eventsRecorded += 1;

      if (isNew) stats.personsCreated += 1;
      else stats.personsUpdated += 1;
    }

    const prev = latestAt.get(item.sourceKind) ?? 0;
    if (item.at > prev) latestAt.set(item.sourceKind, item.at);
  }

  for (const [src, at] of latestAt) db.setWatermark(src, at);

  return stats;
}
