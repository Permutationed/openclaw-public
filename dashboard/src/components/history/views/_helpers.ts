// Pure helpers shared by the /history view server components and their unit
// tests. Kept in a non-component file so bun:test can import without
// triggering React server-component evaluation.

/**
 * Parse a 5-field cron expression and return a human-friendly time label
 * for grouping rows in the schedule grid.
 *
 * Pure-digit minute and hour fields render as "HH:MM" (e.g. "07:30").
 * Common step expressions render as "every Nmin" / "every Nh".
 * For other recurring patterns, the cron string is returned as-is — strictly
 * better than the previous fallback "unscheduled" lie.
 *
 * Returns null only when the input is null/empty/whitespace or has fewer
 * than 2 fields. Callers should treat null as truly unscheduled.
 */
/**
 * Common cron macros. Schedulers like vixie-cron / systemd-timers accept
 * these as shortcuts; we expand them so the schedule grid groups them
 * under a meaningful label instead of "unscheduled".
 */
const CRON_MACROS: Record<string, string> = {
  "@hourly": "every 1h",
  "@daily": "00:00",
  "@midnight": "00:00",
  "@weekly": "00:00 (Sun)",
  "@monthly": "00:00 (1st)",
  "@yearly": "00:00 (Jan 1)",
  "@annually": "00:00 (Jan 1)",
};

export function parseCronTime(cron: string | null | undefined): string | null {
  if (!cron) return null;
  const trimmed = cron.trim();
  if (!trimmed) return null;
  const macro = CRON_MACROS[trimmed.toLowerCase()];
  if (macro) return macro;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) return null;
  const [minute, hour] = parts;
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) {
    return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  }
  // Step minute: "*/N * * * *" → "every Nmin".
  const stepMin = /^\*\/(\d+)$/.exec(minute);
  if (stepMin && (hour === "*" || /^\d+$/.test(hour))) {
    return `every ${stepMin[1]}min`;
  }
  // Step hour: "0 */N * * *" → "every Nh".
  const stepHour = /^\*\/(\d+)$/.exec(hour);
  if (stepHour && /^\d+$/.test(minute)) {
    return `every ${stepHour[1]}h`;
  }
  // Fall back to the cron expression itself — operator at least sees the
  // pattern instead of a generic "unscheduled" label.
  return trimmed;
}

/**
 * Parse an ISO timestamp to epoch milliseconds, returning 0 for invalid or
 * missing input. Used for chronological comparisons that must NOT collapse
 * under timezone offsets the way `localeCompare` does.
 */
export function tsMs(iso: string | undefined | null): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Format an ISO timestamp as HH:MM local time. Returns "—" for missing,
 * empty, or invalid input — never the literal string "Invalid Date".
 */
export function fmtClock(iso: string | undefined | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Format an ISO timestamp as "YYYY-MM-DD HH:MM:SS" UTC. Returns "—" for
 * missing, empty, or invalid input.
 */
export function fmtDate(iso: string | undefined | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}
