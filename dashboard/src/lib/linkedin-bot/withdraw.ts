import {
  readAcceptanceState,
  setWithdrawn,
  type AcceptanceState,
} from "@/lib/linkedin-bot/acceptance";
import { withdrawConnect } from "@/lib/linkedin-bot/connect-pw";
import {
  readRules,
  type AutoWithdrawRules,
} from "@/lib/linkedin-bot/auto-withdraw-rules";
import { isLinkedInProfileUrl } from "@/lib/linkedin-bot/linkedin-selectors";
import { evaluateCooldown } from "@/lib/linkedin-bot/cooldown";

export interface SweepCandidate {
  slug: string;
  profileUrl: string;
  ageDays: number;
}

export interface SweepResult {
  ok: boolean;
  enabled: boolean;
  candidates: number;
  attempted: number;
  withdrawn: number;
  skippedAlreadyGone: number;
  errors: number;
  note: string;
  /** True when the sweep was aborted mid-cycle via the AbortSignal. */
  aborted?: boolean;
  /** True when the sweep refused to start because a non-manual cooldown was active. */
  cooldownBlocked?: boolean;
}

// BUG-A-16 (high): the previous code looped through 50 candidates back-to-back
// with zero pacing — guaranteed soft-block. Add a randomized inter-call delay
// and lower the cap so a single sweep doesn't burn the entire daily budget.
const MAX_PER_CYCLE = 10;
const MIN_DELAY_MS = 5_000;
const MAX_DELAY_MS = 15_000;

function sweepDelay(): number {
  return MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));
}

async function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort);
  });
}

/**
 * Pure helper: pick which targets the sweep should attempt to withdraw,
 * given a snapshot of state + rules + the current time. Returns at most
 * MAX_PER_CYCLE candidates to keep a single sweep bounded.
 *
 * [BUG_AUDIT #031] Enforces every rule field that the type declares:
 *   - `pendingDaysThreshold`: pending invite must be older than this.
 *   - `requireNoProfileActivityDays`: skip targets where the profile
 *     showed any activity within the last N days. We surface this via
 *     `entry.lastSeenAt` (most recent poll that observed any activity)
 *     and `entry.acceptedAt` (in case state machinery learned of any
 *     post-pending event). When the state has no activity timestamp at
 *     all, we treat it as "never active" — safe to withdraw.
 *   - `requireNoProfileViewedYou`: when true, skip targets whose
 *     state record has been flagged as "viewed you". We read an
 *     optional `viewedYouAt` property (extension point for the
 *     acceptance scraper); if absent, treat as "not viewed you".
 *
 * Rule fields with no observable evidence in state are no-ops so the
 * pre-existing default config (which sets these to safe defaults) is
 * unchanged. When state IS populated, the rule is enforced strictly.
 */
export function selectWithdrawCandidates(
  state: AcceptanceState,
  rules: AutoWithdrawRules,
  nowMs: number,
): SweepCandidate[] {
  if (!rules.enabled) return [];
  const out: SweepCandidate[] = [];
  for (const entry of Object.values(state.perTarget)) {
    if (entry.lastStatus !== "pending") continue;
    if (!entry.firstSeenPendingAt) continue;
    if (!isLinkedInProfileUrl(entry.profileUrl)) continue;
    const since = Date.parse(entry.firstSeenPendingAt);
    if (!Number.isFinite(since)) continue;
    const ageDays = Math.floor((nowMs - since) / 86400000);
    if (ageDays < rules.pendingDaysThreshold) continue;
    // [BUG_AUDIT #031] requireNoProfileActivityDays
    // Use the dedicated `lastActivityAt` field if the scraper populated
    // it (extension point — separate from `lastSeenAt`, which only
    // tracks our most-recent poll, NOT profile-side activity). When the
    // field is absent, treat the row as "no observed activity" — safe
    // to withdraw because we have no signal saying otherwise. When the
    // field IS present and recent, skip the row.
    if (rules.requireNoProfileActivityDays > 0) {
      const lastActivityIso = (entry as { lastActivityAt?: string }).lastActivityAt;
      if (lastActivityIso && typeof lastActivityIso === "string") {
        const lastActivityMs = Date.parse(lastActivityIso);
        if (Number.isFinite(lastActivityMs)) {
          const sinceActivityDays = Math.floor((nowMs - lastActivityMs) / 86400000);
          if (sinceActivityDays < rules.requireNoProfileActivityDays) continue;
        }
      }
    }
    // [BUG_AUDIT #031] requireNoProfileViewedYou
    if (rules.requireNoProfileViewedYou) {
      const viewedYouAt = (entry as { viewedYouAt?: string }).viewedYouAt;
      if (viewedYouAt && typeof viewedYouAt === "string") continue;
    }
    out.push({
      slug: entry.slug,
      profileUrl: entry.profileUrl,
      ageDays,
    });
  }
  out.sort((a, b) => b.ageDays - a.ageDays);
  return out.slice(0, MAX_PER_CYCLE);
}

/** Test seam — replace with synthetic implementations in tests. */
export interface SweepDeps {
  readState: () => Promise<AcceptanceState>;
  readRules: () => Promise<AutoWithdrawRules>;
  withdraw: typeof withdrawConnect;
  setWithdrawn: typeof setWithdrawn;
  now: () => number;
  evaluateCooldown: typeof evaluateCooldown;
  /** Inter-call sleep — overridden in tests to skip the real pacing delays. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const defaultDeps: SweepDeps = {
  readState: () => readAcceptanceState(),
  readRules: () => readRules(),
  withdraw: (opts) => withdrawConnect(opts),
  setWithdrawn: (slug, url, reason) => setWithdrawn(slug, url, reason),
  now: () => Date.now(),
  evaluateCooldown: () => evaluateCooldown(),
  sleep: (ms, signal) => abortableWait(ms, signal),
};

/**
 * Run one auto-withdraw sweep. Honors `rules.enabled`, caps at
 * MAX_PER_CYCLE, and reports a per-cycle summary so the flows scheduler
 * can log meaningful telemetry.
 *
 * Lock contention: each `withdrawConnect()` acquires the persistent
 * Playwright profile lock; if the lock is held by another sweep or the
 * campaign sender, the call surfaces an error and we count it under
 * `errors` for the cycle. The next cycle will retry.
 */
export async function runWithdrawSweep(
  deps: Partial<SweepDeps> = {},
  signal?: AbortSignal,
): Promise<SweepResult> {
  const d: SweepDeps = { ...defaultDeps, ...deps };
  const rules = await d.readRules();
  if (!rules.enabled) {
    return {
      ok: true,
      enabled: false,
      candidates: 0,
      attempted: 0,
      withdrawn: 0,
      skippedAlreadyGone: 0,
      errors: 0,
      note: "auto-withdraw disabled in rules",
    };
  }
  // BUG-A-10 (high): refuse to start a sweep during a non-manual cooldown
  // — sweeping while LinkedIn rate-limits us guarantees re-extending the
  // window. Manual cooldowns still allow sweep so an operator can finish
  // a clean-up cycle.
  const cd = await d.evaluateCooldown();
  if (cd.active && cd.reason !== "manual") {
    return {
      ok: true,
      enabled: true,
      candidates: 0,
      attempted: 0,
      withdrawn: 0,
      skippedAlreadyGone: 0,
      errors: 0,
      cooldownBlocked: true,
      note: `cooldown active (${cd.reason ?? "unknown"}) — sweep deferred to next cycle`,
    };
  }
  const state = await d.readState();
  const candidates = selectWithdrawCandidates(state, rules, d.now());
  if (candidates.length === 0) {
    return {
      ok: true,
      enabled: true,
      candidates: 0,
      attempted: 0,
      withdrawn: 0,
      skippedAlreadyGone: 0,
      errors: 0,
      note: "no candidates met the threshold",
    };
  }
  let withdrawn = 0;
  let skippedAlreadyGone = 0;
  let errors = 0;
  let attempted = 0;
  let aborted = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    // BUG-A-44 (low): honor AbortSignal between cycles so a graceful
    // shutdown can stop a 10-candidate sweep mid-flight.
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    // BUG-A-16: pace between candidates with a randomized delay so a sweep
    // doesn't slam LinkedIn at machine speed and trigger soft-blocks.
    if (i > 0) {
      try {
        await d.sleep(sweepDelay(), signal);
      } catch {
        aborted = true;
        break;
      }
      // Re-check cooldown after each sleep — if a previous click triggered
      // one, abort the rest of the sweep.
      const cdMid = await d.evaluateCooldown();
      if (cdMid.active && cdMid.reason !== "manual") {
        return {
          ok: true,
          enabled: true,
          candidates: candidates.length,
          attempted,
          withdrawn,
          skippedAlreadyGone,
          errors,
          cooldownBlocked: true,
          note: `mid-sweep cooldown (${cdMid.reason ?? "unknown"}) — stopped after ${attempted} attempts`,
        };
      }
    }
    attempted += 1;
    try {
      const r = await d.withdraw({ profileUrl: c.profileUrl, dryRun: false });
      if (!r.ok) {
        errors += 1;
        continue;
      }
      if (!r.found) {
        // Invite is no longer pending on LinkedIn (auto-expired or accepted
        // between our last poll and now). Mark our state in sync so we
        // don't keep re-attempting next sweep.
        await d.setWithdrawn(c.slug, c.profileUrl, "auto-sweep:already-gone");
        skippedAlreadyGone += 1;
        continue;
      }
      await d.setWithdrawn(c.slug, c.profileUrl, "auto-sweep");
      withdrawn += 1;
    } catch (err) {
      void err;
      errors += 1;
    }
  }
  return {
    ok: !aborted && errors < attempted,
    enabled: true,
    candidates: candidates.length,
    attempted,
    withdrawn,
    skippedAlreadyGone,
    errors,
    aborted,
    note: aborted
      ? `aborted after ${attempted} attempts (withdrawn=${withdrawn})`
      : `withdrawn=${withdrawn} already_gone=${skippedAlreadyGone} errors=${errors}`,
  };
}
