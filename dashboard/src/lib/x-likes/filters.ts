import { codepointLength } from "@/lib/x/rules";

/**
 * Generation-time filters. Applied AFTER the model returns drafts, BEFORE
 * appending them to drafts.jsonl. Also applied at approve-time for both
 * raw and edited text, so a manual edit can't slip a banned pattern past
 * the gate.
 *
 * Three rules — kept in one place so the corpus of safety logic is auditable:
 *   1. Length 20 ≤ chars ≤ 280 (X hard limit, plus a min to skip stub
 *      outputs like "ok")
 *   2. No @-mentions, URLs (incl. bare domains), or hashtags
 *   3. Dedupe vs current pending drafts (case-insensitive, punctuation-stripped)
 *
 * If any rule fires the draft is dropped silently — caller logs the count.
 */

const MENTION = /@[A-Za-z0-9_]+/;
// Protocol URLs.
const PROTOCOL_URL = /https?:\/\/\S+/i;
// www-prefixed bare URLs (e.g. www.example.com).
const WWW_URL = /\bwww\.[a-z0-9-]+\.[a-z]{2,}\b/i;
// Bare domain with a known TLD. Conservative list — adding TLDs is safer
// than missing them since we'd rather false-positive than autoposting a
// link to attacker-chosen content. (X auto-links these on render.)
//
// Expanded post-rescue: top-100 popular TLDs covering the
// long tail X auto-links. If a TLD slips through, X will create the link
// and the user is responsible (the human-in-loop is the last gate).
const KNOWN_TLDS = [
  // Generic
  "com", "org", "net", "info", "biz", "name", "pro", "mobi",
  // Tech / startup
  "io", "ai", "co", "app", "dev", "xyz", "tech", "cloud", "computer",
  "digital", "software", "systems", "online", "site", "website", "page",
  "design", "studio", "ventures", "space", "world", "store", "shop",
  // Media / personal
  "blog", "news", "media", "tv", "fm", "press", "report", "review",
  "video", "audio", "art", "photo", "photography", "gallery",
  // Finance / business
  "finance", "money", "bank", "fund", "capital", "exchange", "market",
  "consulting", "agency", "company", "group", "ltd", "llc", "inc",
  // Education / gov / mil
  "edu", "gov", "mil", "academy", "school", "university", "college",
  // Country
  "us", "uk", "ca", "de", "fr", "jp", "cn", "ru", "in", "br", "au",
  "nl", "es", "it", "se", "no", "fi", "dk", "ch", "at", "be",
  "mx", "ar", "kr", "tw", "hk", "sg", "nz", "ie",
  // Hacker-favorite short / vanity
  "to", "ly", "gg", "sh", "ws", "fyi", "so", "wtf", "lol", "love",
  "life", "fun", "run", "team", "club", "guru", "ninja", "expert",
  // Health / science
  "health", "care", "med", "fit", "bio", "science",
  // Other common
  "today", "now", "live", "events", "social", "chat", "email",
];
const BARE_DOMAIN = new RegExp(
  `\\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9-]+)+\\.(?:${KNOWN_TLDS.join("|")})\\b(?:/[^\\s]*)?`,
  "i",
);
// Single-label-before-tld variant (catches `tryastraea.com` exactly):
const SHORT_BARE_DOMAIN = new RegExp(
  `\\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.(?:${KNOWN_TLDS.join("|")})\\b(?:/[^\\s]*)?`,
  "i",
);
const HASHTAG = /#[A-Za-z0-9_]+/;

const MIN_LENGTH = 20;
const MAX_LENGTH = 280;

export interface FilterReport {
  kept: string[];
  rejected: Array<{ text: string; reason: string }>;
}

export interface FilterOptions {
  /** Minimum length to enforce. Default 20. Approval-time can lower if needed. */
  minLength?: number;
}

/** Returned by filterOne. Distinguishes per-input rejection reason from kept. */
export type FilterOneResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

/**
 * Apply the same rules to a single string. Used at approve-time on both raw
 * and edited drafts (fixes A5-14).
 *
 * Length is measured in Unicode code points (not UTF-16 code units) to
 * match the gate's validate() and X's own counting. Without this, an
 * emoji-heavy tweet could pass validate() (which uses code points) and
 * then get rejected here for being twice as long [C-9].
 */
export function filterOne(input: string, opts: FilterOptions = {}): FilterOneResult {
  const text = input.trim();
  const min = opts.minLength ?? MIN_LENGTH;
  // Code-point length (shared with rules.validate) so emoji-heavy posts
  // are counted the same way the gate, browser sender, and X itself
  // count them [C-9].
  const len = codepointLength(text);
  if (len < min) return { ok: false, reason: `too short (<${min} chars)` };
  if (len > MAX_LENGTH) return { ok: false, reason: `too long (>${MAX_LENGTH} chars)` };
  if (MENTION.test(text)) return { ok: false, reason: "contains @-mention" };
  if (PROTOCOL_URL.test(text)) return { ok: false, reason: "contains URL" };
  if (WWW_URL.test(text)) return { ok: false, reason: "contains www. URL" };
  if (BARE_DOMAIN.test(text) || SHORT_BARE_DOMAIN.test(text)) {
    return { ok: false, reason: "contains bare domain (X auto-links it)" };
  }
  if (HASHTAG.test(text)) return { ok: false, reason: "contains hashtag" };
  return { ok: true, text };
}

export function filterDrafts(
  candidates: string[],
  existingPending: string[],
  opts: FilterOptions = {},
): FilterReport {
  const kept: string[] = [];
  const rejected: FilterReport["rejected"] = [];
  const seen = new Set<string>(existingPending.map(normalize));

  for (const raw of candidates) {
    const r = filterOne(raw, opts);
    if (!r.ok) {
      rejected.push({ text: raw, reason: r.reason });
      continue;
    }
    const norm = normalize(r.text);
    if (seen.has(norm)) {
      rejected.push({ text: raw, reason: "duplicate of pending draft" });
      continue;
    }
    seen.add(norm);
    kept.push(r.text);
  }

  return { kept, rejected };
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
