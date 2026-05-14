/**
 * Minimal 5-field cron expression evaluator. Supports:
 *   - exact integers (0, 15)
 *   - wildcard (*)
 *   - lists (1,15,30)
 *   - ranges (1-5)
 *   - step values (* /5, 0-59/15)
 * Fields: minute (0-59) hour (0-23) dom (1-31) month (1-12) dow (0-7, 0=7=Sun)
 */

export interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  /** Whether dom was specified as a wildcard (`*`). */
  domIsWildcard: boolean;
  /** Whether dow was specified as a wildcard (`*`). */
  dowIsWildcard: boolean;
}

const RANGES = {
  minute: [0, 59],
  hour: [0, 23],
  dom: [1, 31],
  month: [1, 12],
  dow: [0, 6],
} as const;

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron expression must have 5 fields, got ${parts.length}: "${expr}"`);
  }
  const domField = parts[2];
  const dowField = parts[4];
  return {
    minute: parseField(parts[0], RANGES.minute[0], RANGES.minute[1]),
    hour: parseField(parts[1], RANGES.hour[0], RANGES.hour[1]),
    dom: parseField(domField, RANGES.dom[0], RANGES.dom[1]),
    month: parseField(parts[3], RANGES.month[0], RANGES.month[1]),
    dow: parseField(dowField, RANGES.dow[0], RANGES.dow[1], { sundayWraps: true }),
    // Track wildcard-ness so nextRunAfter can implement standard OR semantics for dom/dow when both restricted.
    domIsWildcard: isFieldWildcard(domField),
    dowIsWildcard: isFieldWildcard(dowField),
  };
}

function isFieldWildcard(field: string): boolean {
  // ONLY exact "*" is a true wildcard. `*/N` is a STEPPED restricted set
  // (e.g. `*/2` for dom = {1,3,5,...,31}), not unrestricted. Treating it
  // as wildcard caused stepped-day cron expressions like `0 0 */2 * *`
  // to fire every day instead of every other day.
  return field.split(",").every((p) => p === "*");
}

function parseField(
  field: string,
  min: number,
  max: number,
  opts: { sundayWraps?: boolean } = {},
): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const stepMatch = part.match(/^(.*)\/(\d+)$/);
    const stepRaw = stepMatch ? Number(stepMatch[2]) : 1;
    // Reject step <= 0 or non-integer; `*/0` would loop forever and freeze the scheduler.
    const step = stepRaw;
    const head = stepMatch ? stepMatch[1] : part;
    if (!Number.isFinite(step) || !Number.isInteger(step) || step < 1) {
      throw new Error(`invalid cron step value '${stepMatch?.[2] ?? step}' in '${field}' (must be a positive integer)`);
    }
    // [D-8] Reject step values >= the field range. `*/60` for the 0..59
    // minute field would otherwise produce {0} only — the user almost
    // certainly typed `*/60 * * * *` expecting hourly, but the silent result
    // is "minute 0 of every hour" (i.e. once per hour) which is correct,
    // but `*/100` produces the same single-fire behavior across larger
    // fields and is almost always a typo. Surface the misuse loudly.
    if (head === "*" || (head.includes("-") && stepMatch)) {
      const span = max - min + 1;
      if (step >= span) {
        throw new Error(
          `cron step value '${step}' in '${field}' is >= the field range (${span}); the expression would fire only at the minimum value. Did you mean a smaller step?`,
        );
      }
    }
    let lo = min;
    let hi = max;
    if (head === "*") {
      // full range
    } else if (head.includes("-")) {
      const [a, b] = head.split("-").map(Number);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) {
        throw new Error(`invalid cron range '${head}' in '${field}'`);
      }
      // [BUG_AUDIT #114] Ranges like `5-99 * * * *` (hi > max) silently
      // produce a clamped set or — when lo also exceeds max — an empty
      // set. Reject loudly so a typo doesn't disable the flow.
      if (a < min || b > max) {
        throw new Error(
          `cron range '${head}' in '${field}' is outside [${min}, ${max}]`,
        );
      }
      lo = a;
      hi = b;
    } else {
      // Reject non-numeric bare values loudly so a typo doesn't silently produce a flow that never fires.
      let v = Number(head);
      if (!Number.isFinite(v) || !Number.isInteger(v)) {
        throw new Error(`invalid cron value '${head}' in '${field}'`);
      }
      // [BUG_AUDIT #024] Standard cron allows `7` as an alias for Sunday (0)
      // in the day-of-week field. Without this remap, `0 0 * * 7` is rejected
      // because 7 > max (6). Canonicalize 7 → 0 before range validation.
      if (opts.sundayWraps && v === 7) {
        v = 0;
      }
      // [BUG_AUDIT #142] Step-shorthand: `N/step` means "starting at N,
      // every `step` units up to the field max". Without this branch,
      // `0/15` for the minute field collapsed to lo=hi=0 and the loop
      // only inserted minute 0 — so a flow scheduled "every 15 minutes
      // starting at minute 0" only fired hourly.
      //
      // Standard cron treats `0/15` exactly the same as `0-59/15` for
      // the minute field. Apply the same expansion for any field.
      if (stepMatch && step > 1) {
        lo = v;
        hi = max;
      } else {
        lo = v;
        hi = v;
      }
      // [BUG_AUDIT #114] Bare values must be inside the field range.
      // Without this guard, `0 24 * * *` accepted hour=24 and produced an
      // empty set after the `if (v >= min && v <= max)` filter below — so
      // `isDue` silently returned false forever.
      if (v < min || v > max) {
        throw new Error(
          `cron value '${v}' in '${field}' is outside [${min}, ${max}]`,
        );
      }
    }
    for (let i = lo; i <= hi; i += step) {
      let v = i;
      if (opts.sundayWraps && v === 7) v = 0;
      if (v >= min && v <= max) out.add(v);
    }
  }
  return out;
}

export function nextRunAfter(parsed: ParsedCron, after: Date): Date {
  // Walk forward minute-by-minute up to 366 days (handles every realistic
  // expression including leap-year edge cases).
  //
  // [BUG_AUDIT #115] DST gap-shift semantics: on spring-forward days, a
  // local time like 02:30 does not exist (the clock jumps from 01:59 →
  // 03:00). Cron expressions like `30 2 * * *` would otherwise skip the
  // entire day silently — we want to FIRE on the next existing local
  // minute (03:30 on the gap day) rather than wait until tomorrow.
  //
  // Detection: after stepping one local minute, the wall clock should
  // advance by exactly 60_000 ms. On a DST spring-forward boundary, it
  // advances by 3_660_000 ms (60_000 + the skipped hour). When that
  // happens, we know a gap was crossed; if the prior hour:minute would
  // have been a match for the cron expression, fire at the post-jump
  // wall-clock instant (gap-shift). This matches the documented behavior
  // of fcron/anacron and is the least-surprise default per BUG_AUDIT #115.
  const candidate = new Date(after.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i += 1) {
    if (
      parsed.minute.has(candidate.getMinutes()) &&
      parsed.hour.has(candidate.getHours()) &&
      parsed.month.has(candidate.getMonth() + 1)
    ) {
      // Standard cron dom/dow: both wildcard = any; one restricted = enforce that one; both restricted = OR.
      const domMatches = parsed.dom.has(candidate.getDate());
      const dowMatches = parsed.dow.has(candidate.getDay());
      let dayOk: boolean;
      if (parsed.domIsWildcard && parsed.dowIsWildcard) dayOk = true;
      else if (parsed.domIsWildcard) dayOk = dowMatches;
      else if (parsed.dowIsWildcard) dayOk = domMatches;
      else dayOk = domMatches || dowMatches;
      if (dayOk) return new Date(candidate.getTime());
    }
    // [BUG_AUDIT #115 + rescue follow-up] Step one local minute and detect
    // spring-forward jumps. On a DST boundary, JS's setMinutes normalizes
    // the skipped local time forward, but the UTC delta is still exactly
    // 60_000ms — so the previous `advanceMs > 60_000` heuristic NEVER
    // tripped. Detect the gap by comparing the post-step LOCAL hour and
    // minute against what they would have been with no DST jump.
    const beforeMs = candidate.getTime();
    const beforeHour = candidate.getHours();
    const beforeMinute = candidate.getMinutes();
    candidate.setMinutes(candidate.getMinutes() + 1);
    const advanceMs = candidate.getTime() - beforeMs;
    const expectedPostHour =
      beforeMinute === 59 ? (beforeHour + 1) % 24 : beforeHour;
    const expectedPostMinute = beforeMinute === 59 ? 0 : beforeMinute + 1;
    const postHourActual = candidate.getHours();
    const postMinuteActual = candidate.getMinutes();
    const localGapDetected =
      postHourActual !== expectedPostHour ||
      postMinuteActual !== expectedPostMinute;
    if (
      localGapDetected &&
      advanceMs > 0 &&
      advanceMs <= 4 * 60 * 60_000
    ) {
      // Spring-forward gap. Iterate over the local (hour, minute) pairs
      // that the wall clock skipped — starting just AFTER (beforeHour,
      // beforeMinute) and ending just BEFORE the post-jump (hour, minute).
      // If any of those pairs match the cron expression for the same
      // calendar date as `beforeMs`, fire at the post-jump candidate now.
      const post = candidate;
      const postHour = post.getHours();
      const postMinute = post.getMinutes();
      // Total local minutes from beforeHour:beforeMinute to postHour:postMinute.
      const startTotal = beforeHour * 60 + beforeMinute;
      let endTotal = postHour * 60 + postMinute;
      if (endTotal < startTotal) endTotal += 24 * 60; // safety: wrap to next day
      let matched = false;
      // Skipped pairs are (startTotal, endTotal) exclusive.
      for (let total = startTotal + 1; total < endTotal; total += 1) {
        const hour = Math.floor(total / 60) % 24;
        const minute = total % 60;
        if (
          parsed.minute.has(minute) &&
          parsed.hour.has(hour) &&
          parsed.month.has(post.getMonth() + 1)
        ) {
          matched = true;
          break;
        }
      }
      if (matched) {
        const domMatches = parsed.dom.has(post.getDate());
        const dowMatches = parsed.dow.has(post.getDay());
        let dayOk: boolean;
        if (parsed.domIsWildcard && parsed.dowIsWildcard) dayOk = true;
        else if (parsed.domIsWildcard) dayOk = dowMatches;
        else if (parsed.dowIsWildcard) dayOk = domMatches;
        else dayOk = domMatches || dowMatches;
        if (dayOk) return new Date(candidate.getTime());
      }
    }
  }
  throw new Error("no matching cron tick within a year");
}

/**
 * Returns true if `expr` is a syntactically valid 5-field cron expression.
 * Accepts all values accepted by parseCron (including DOW `7` = Sunday alias).
 */
export function isValidCronExpr(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}
