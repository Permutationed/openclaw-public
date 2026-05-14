/**
 * Poisson-process inter-arrival delay for paced outbound sends.
 *
 * Mean delay = windowMinutes / total. Drawn from an exponential
 * distribution so sends clump naturally (3 in 10 min, then 0 for 10)
 * instead of arriving on a metronome that pattern-matches as a bot.
 *
 * No artificial daily cap is applied here. If LinkedIn presents a limit,
 * the sender's cooldown detector records it and pauses. Pure function of
 * (total, windowMinutes, Math.random()) — shared by the in-process worker
 * and any long-running CLI sender so they pace identically.
 */
export function computeBurstDelayMs(total: number, windowMinutes: number): number {
  if (total <= 0 || windowMinutes <= 0) return 60_000;
  const meanMin = windowMinutes / total;
  const u = Math.max(1e-9, Math.random()); // avoid log(0) → Infinity
  const exp = -Math.log(u) * meanMin;
  return Math.max(0, Math.round(exp * 60_000));
}

/**
 * Returns ms until quiet hours end, or 0 if not currently in quiet hours.
 * quietHoursLocal format: "HH-HH" (e.g. "22-7").
 *
 * `setHours()` is DST-unsafe on spring-forward days — `setHours(7)` on a
 * day where 02:00 → 03:00 jumps lands at the wrong instant when the start
 * is past the DST gap. Instead of trying to construct the target Date
 * directly, we step minute-by-minute (cheap; max ~24*60 iterations) and
 * pick the first minute that is no longer inside the quiet window. This
 * is automatically DST-correct because each Date construction respects
 * the actual local-time-to-UTC mapping the runtime knows about.
 */
export function msUntilQuietHoursEnd(spec: string, nowOverride?: Date): number {
  const m = spec.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return 0;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  if (start < 0 || start > 23 || end < 0 || end > 23) return 0;
  if (start === end) return 0;
  const now = nowOverride ?? new Date();
  if (!isInQuietHours(now.getHours(), start, end)) return 0;
  // Walk forward one minute at a time, checking the local hour at that
  // moment. Stop at the first minute that is OUT of the quiet window.
  // Cap at 24h so a malformed spec can't loop unbounded.
  const stepMs = 60_000;
  for (let i = 1; i <= 24 * 60; i += 1) {
    const probe = new Date(now.getTime() + i * stepMs);
    if (!isInQuietHours(probe.getHours(), start, end)) {
      return probe.getTime() - now.getTime();
    }
  }
  return 24 * 60 * 60_000;
}

function isInQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end
    ? hour >= start && hour < end
    : hour >= start || hour < end;
}
