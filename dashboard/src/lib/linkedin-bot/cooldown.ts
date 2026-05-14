import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { notify } from "@/lib/linkedin-bot/notify";
import { withFileLock, atomicWriteJson } from "@/lib/file-lock";
import { parseFiniteInt } from "@/lib/safe-num";

function cooldownFile(): string {
  return join(env.HOME, ".openclaw", "dashboard", "linkedin", "cooldown.json");
}

export type CooldownReason =
  | "weekly_invite_limit"
  | "checkpoint"
  | "captcha"
  | "account_restricted"
  | "manual"
  | "burst_throttle"
  | "navigation_blocked";

export interface Cooldown {
  active: boolean;
  reason: CooldownReason | null;
  detail: string | null;
  detectedAt: string | null;
  /** ISO timestamp when the cooldown ends. null = manually cleared only. */
  until: string | null;
  manuallyClearedAt: string | null;
  /**
   * BUG-A-49 (low): the campaign slug that triggered the cooldown, if any.
   * Optional / backwards-compat — older cooldown.json files won't have it.
   * Used to give the operator forensic traceability when telegram alerts
   * are silently dropped (e.g. notify outage during a high-severity event).
   */
  campaignSlug?: string | null;
}

export const CLEAR: Cooldown = {
  active: false,
  reason: null,
  detail: null,
  detectedAt: null,
  until: null,
  manuallyClearedAt: null,
  campaignSlug: null,
};

const DEFAULT_DURATIONS_MS: Record<CooldownReason, number> = {
  weekly_invite_limit: 7 * 24 * 60 * 60 * 1000,
  checkpoint: 24 * 60 * 60 * 1000,
  captcha: 6 * 60 * 60 * 1000,
  account_restricted: 7 * 24 * 60 * 60 * 1000,
  burst_throttle: 60 * 60 * 1000,
  navigation_blocked: 30 * 60 * 1000,
  manual: 60 * 60 * 1000,
};

// Single source of truth so adding to CooldownReason flags this as missing at compile time.
const REASON_GUARD = {
  weekly_invite_limit: true,
  checkpoint: true,
  captcha: true,
  account_restricted: true,
  manual: true,
  burst_throttle: true,
  navigation_blocked: true,
} satisfies Record<CooldownReason, true>;
export const VALID_REASONS: ReadonlySet<CooldownReason> = new Set(
  Object.keys(REASON_GUARD) as CooldownReason[],
);

/**
 * Read cooldown state. Distinguishes:
 * - File missing (ENOENT) → return CLEAR (legitimate fresh state).
 * - File unreadable / malformed → fail-closed: return a manual cooldown for
 *   1h so the sender does not blast through a corrupted safety gate.
 */
export async function getCooldown(): Promise<Cooldown> {
  let raw: string;
  try {
    raw = await fs.readFile(cooldownFile(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...CLEAR };
    }
    const synthetic = failClosedFromError(
      `cooldown file unreadable: ${(err as Error).message}`,
    );
    void persistFailClosedRepair(synthetic);
    return synthetic;
  }
  let parsed: Partial<Cooldown>;
  try {
    parsed = JSON.parse(raw) as Partial<Cooldown>;
  } catch {
    const synthetic = failClosedFromError(
      "cooldown file is corrupted (JSON parse failed)",
    );
    // BUG-A-55 (medium): persist the synthetic state on first detection so
    // the cooldown gets a stable "until" timestamp and the next read flows
    // through the normal expiry branch instead of re-extending forever.
    void persistFailClosedRepair(synthetic);
    return synthetic;
  }
  return normalize(parsed);
}

function failClosedFromError(detail: string): Cooldown {
  return {
    active: true,
    reason: "manual",
    detail,
    detectedAt: new Date().toISOString(),
    until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    manuallyClearedAt: null,
  };
}

// BUG-A-55 (medium): when getCooldown's fail-closed path fires (corrupted
// cooldown.json), every subsequent read re-computes a fresh `until: now+1h`
// but never writes it back. The cooldown therefore never auto-expires — it
// just keeps re-extending the synthetic 1h window on every poll. Try to
// repair the file by persisting the synthetic state on first fail-closed
// detection so the operator gets a stable "until" timestamp and the next
// read flows through the normal expiry branch. Best-effort: a write failure
// here is non-fatal (the next read just falls into the same branch).
async function persistFailClosedRepair(synthetic: Cooldown): Promise<void> {
  try {
    await persist(synthetic);
  } catch {
    /* best-effort repair; next read will retry */
  }
}

export async function setCooldown(
  reason: CooldownReason,
  opts: { durationMs?: number; detail?: string; until?: string; campaignSlug?: string } = {},
): Promise<Cooldown> {
  if (!VALID_REASONS.has(reason)) {
    throw new Error(`invalid cooldown reason: ${String(reason)}`);
  }
  const now = new Date();
  // until/duration must produce a future ISO so the auto-expire branch can fire.
  let untilIso: string;
  if (opts.until) {
    const t = Date.parse(opts.until);
    if (!t || t <= now.getTime()) {
      throw new Error(`invalid cooldown 'until' timestamp: ${opts.until}`);
    }
    untilIso = new Date(t).toISOString();
  } else {
    const duration = parseFiniteInt(
      opts.durationMs ?? DEFAULT_DURATIONS_MS[reason],
      DEFAULT_DURATIONS_MS[reason],
      { min: 60_000, max: 30 * 24 * 60 * 60 * 1000 },
    );
    untilIso = new Date(now.getTime() + duration).toISOString();
  }
  const cooldown: Cooldown = {
    active: true,
    reason,
    detail: opts.detail ? String(opts.detail).slice(0, 500) : null,
    detectedAt: now.toISOString(),
    until: untilIso,
    manuallyClearedAt: null,
    // BUG-A-49: persist the slug so the operator can reconstruct
    // "which campaign tripped this" even when the telegram alert was
    // dropped (notify outage etc.).
    campaignSlug: opts.campaignSlug ?? null,
  };
  await persist(cooldown);
  await notifyCooldown(reason, untilIso, opts.detail, opts.campaignSlug);
  return cooldown;
}

async function notifyCooldown(
  reason: CooldownReason,
  until: string,
  detail: string | null | undefined,
  campaignSlug: string | undefined,
): Promise<void> {
  const kindByReason: Record<CooldownReason, import("@/lib/linkedin-bot/notify").NotifyKind> = {
    weekly_invite_limit: "cooldown_weekly",
    captcha: "cooldown_captcha",
    checkpoint: "cooldown_checkpoint",
    account_restricted: "cooldown_restricted",
    burst_throttle: "cooldown_burst",
    navigation_blocked: "cooldown_burst",
    manual: "manual",
  };
  const kind = kindByReason[reason];
  const titleByReason: Record<CooldownReason, string> = {
    weekly_invite_limit: "Weekly invite limit hit — drip paused",
    captcha: "LinkedIn captcha — human verification needed",
    checkpoint: "LinkedIn checkpoint — re-login or verify",
    account_restricted: "Account restricted — pause and review",
    burst_throttle: "LinkedIn rate-limit — drip paused",
    navigation_blocked: "LinkedIn navigation blocked — drip paused",
    manual: "Manual cooldown set",
  };
  // BUG-A-41 (low): when two concurrent connect attempts each detect a
  // different cooldown (one weekly_limit, one captcha), persist serializes
  // (last writer wins on disk) but the un-awaited notifyCooldown calls
  // race — telegram receives both alerts and the disk shows only the
  // last reason. Re-read state before alerting and skip when our reason
  // is no longer the persisted one (the winning concurrent caller's
  // notifyCooldown will alert with the correct reason).
  try {
    const onDisk = await getCooldown();
    if (onDisk.active && onDisk.reason !== reason) {
      // A more recent setCooldown won the persist race. Suppress this
      // alert to keep telegram in sync with disk.
      return;
    }
  } catch {
    /* if read fails, fall through and notify — better than dropping */
  }
  const friendlyUntil = formatRelativeUntil(until);
  const lines = [
    `Reason: ${reason}`,
    detail ? `Detail: ${detail}` : null,
    campaignSlug ? `Campaign: ${campaignSlug}` : null,
    `Resumes ${friendlyUntil}.`,
    `Override at /linkedin if needed.`,
  ].filter(Boolean);
  // BUG-A-33 (medium): the previous `void notify(...)` discarded both the
  // promise resolution AND any thrown error. notify writes to
  // notifications.jsonl + notify-state.json — any disk error there meant
  // the cooldown got persisted but the operator never received an alert,
  // and the throw was silently swallowed at the void boundary. Await the
  // notify call (and catch separately) so we can surface failures via the
  // returned promise rather than dropping them on the floor. The setCooldown
  // caller already awaits this function, so the wait is bounded.
  try {
    await notify({
      kind,
      title: titleByReason[reason],
      body: lines.join("\n"),
      urgent: reason === "captcha" || reason === "checkpoint" || reason === "account_restricted",
    });
  } catch (err) {
    // Don't throw — cooldown persistence already succeeded; an alert
    // failure shouldn't poison setCooldown. But DO log so the operator
    // can see in audit/console that the alert never fired.
    console.warn(
      `[linkedin-bot/cooldown] notifyCooldown failed for reason=${reason}: ${(err as Error).message}`,
    );
  }
}

/** Future-tense relative duration ("in ~5m"). Math.ceil so 25s shows "in ~1m" not the misleading "in ~0m". */
export function formatRelativeUntil(iso: string): string {
  const then = Date.parse(iso);
  const now = Date.now();
  if (!Number.isFinite(then) || then <= now) return "soon";
  const ms = then - now;
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `in ~${min}m`;
  const hr = Math.ceil(min / 60);
  if (hr < 24) return `in ~${hr}h`;
  const day = Math.ceil(hr / 24);
  return `in ~${day}d`;
}

export async function clearCooldown(): Promise<Cooldown> {
  const cooldown: Cooldown = {
    ...CLEAR,
    manuallyClearedAt: new Date().toISOString(),
  };
  await persist(cooldown);
  return cooldown;
}

/** Auto-expire and return current state; locks the read-modify-write so a concurrent setCooldown isn't clobbered. */
export async function evaluateCooldown(): Promise<Cooldown> {
  // Fast path: if not active, no write needed — stay lock-free.
  const initial = await getCooldown();
  if (!initial.active) return initial;
  if (!initial.until) return initial;
  if (Date.parse(initial.until) > Date.now()) return initial;

  // Slow path: take the lock and re-read so we don't clobber a fresh
  // setCooldown that landed between our read and write.
  const file = cooldownFile();
  return await withFileLock(file, async () => {
    const cd = await getCooldown();
    if (!cd.active) return cd;
    if (!cd.until) return cd;
    if (Date.parse(cd.until) > Date.now()) return cd;
    const next: Cooldown = { ...CLEAR };
    await atomicWriteJson(file, next);
    return next;
  });
}

async function persist(cd: Cooldown): Promise<void> {
  const file = cooldownFile();
  await withFileLock(file, () => atomicWriteJson(file, cd));
}

function normalize(p: Partial<Cooldown>): Cooldown {
  return {
    active: p.active === true,
    reason: (p.reason as CooldownReason) ?? null,
    detail: p.detail ?? null,
    detectedAt: p.detectedAt ?? null,
    until: p.until ?? null,
    manuallyClearedAt: p.manuallyClearedAt ?? null,
  };
}

/** Detect rate-limit/restriction signals from a Playwright page after a connect attempt. */
export interface CooldownProbe {
  reason: CooldownReason;
  detail: string;
  /** Override default duration. Used for explicit "try again in X" messages. */
  durationMs?: number;
}

export async function probeForCooldown(page: import("playwright").Page): Promise<CooldownProbe | null> {
  const url = page.url();
  if (/\/checkpoint/i.test(url)) {
    return { reason: "checkpoint", detail: `redirected to ${url}` };
  }
  if (/\/authwall/i.test(url)) {
    return { reason: "checkpoint", detail: "hit authwall" };
  }
  let bodyText = "";
  try {
    bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 5000) ?? "");
  } catch {
    return null;
  }
  const lower = bodyText.toLowerCase();
  if (lower.includes("you've reached the weekly invitation limit") || lower.includes("weekly invitation limit")) {
    return {
      reason: "weekly_invite_limit",
      detail: "weekly invite limit message visible",
    };
  }
  if (lower.includes("you have reached the maximum") && lower.includes("invitation")) {
    return {
      reason: "weekly_invite_limit",
      detail: "max invitation message visible",
    };
  }
  if (lower.includes("we've restricted your account") || lower.includes("your account has been restricted")) {
    return {
      reason: "account_restricted",
      detail: "account restricted notice",
    };
  }
  if (lower.includes("verify your identity") || lower.includes("complete this security check")) {
    return { reason: "captcha", detail: "verification challenge visible" };
  }
  if (lower.includes("please slow down") || lower.includes("you're going too fast")) {
    return { reason: "burst_throttle", detail: "rate-limit notice" };
  }
  return null;
}
