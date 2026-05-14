import type { LeadsDb } from "./db";

const ANGLE_RE = /<([^>]+)>/;

export function extractDomain(input: string): string {
  if (!input) return "";
  const m = input.match(ANGLE_RE);
  const raw = (m ? m[1] : input).trim();
  const at = raw.lastIndexOf("@");
  if (at < 0) return "";
  return raw.slice(at + 1).toLowerCase();
}

export const DEFAULT_MUTE_PATTERNS: Array<{ pattern: string; patternType: "domain" | "regex" }> = [
  { pattern: "em.efollett.com", patternType: "domain" },
  { pattern: "svc4all.stanford.edu", patternType: "domain" },
  { pattern: "sharesupporters.stanford.edu", patternType: "domain" },
  { pattern: "lists.stanford.edu", patternType: "domain" },
  { pattern: "noreply.stanford.edu", patternType: "domain" },
  { pattern: "^do[-]?not[-]?reply@", patternType: "regex" },
  { pattern: "^no[-]?reply@", patternType: "regex" },
  { pattern: "^bounces?[+]?", patternType: "regex" },
  { pattern: "^postmaster@", patternType: "regex" },
];

export function seedDefaultMutes(db: LeadsDb): void {
  for (const m of DEFAULT_MUTE_PATTERNS) db.addMute(m);
}
