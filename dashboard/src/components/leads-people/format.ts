/**
 * Tiny formatters used by the leads UI. Kept tree-shakeably separate from
 * the React components so the table/list helpers can import them without
 * pulling React into pure-data paths (and vice versa).
 */

/**
 * "2h ago", "3 days ago", "—". Accepts unix-seconds-or-millis; we normalize
 * by detecting the magnitude (seconds < 1e12 < millis).
 */
export function timeAgo(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const diff = Date.now() - ms;
  if (diff < 0) return "just now";
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  const yr = Math.floor(mo / 12);
  return `${yr}y ago`;
}

/**
 * Lookup the most recent provenance entry for a given field. Returns the
 * source kind (e.g. "email", "granola") to render as a "· source" tag.
 */
export function provenanceFor(
  fieldSources: { field: string; sourceKind: string; observedAt: number }[],
  field: string,
): string | null {
  let best: { sourceKind: string; observedAt: number } | null = null;
  for (const fs of fieldSources) {
    if (fs.field !== field) continue;
    if (!best || fs.observedAt > best.observedAt) best = fs;
  }
  return best?.sourceKind ?? null;
}
