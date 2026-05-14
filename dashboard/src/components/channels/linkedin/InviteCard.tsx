"use client";
import { cn } from "@/lib/utils";
import { safeExternalHref } from "@/components/safe-href";

// B#9: never bind a target.profileUrl into an anchor href without scheme +
// host validation. Targets are operator-supplied (CSV/CRM imports) and
// could carry a deceptive `javascript:` or non-LinkedIn host.
const LINKEDIN_HOSTS = ["linkedin.com"] as const;

export type InviteStatus = "pending" | "accepted" | "withdrawn" | "unknown";

export interface InviteTarget {
  slug: string;
  name: string;
  profileUrl: string;
  /** Optional headline/role line — surfaced when available, omitted otherwise. */
  role?: string;
  lastStatus: InviteStatus;
  firstSeenPendingAt?: string;
  acceptedAt?: string;
  withdrawnAt?: string;
}

interface Props {
  target: InviteTarget;
  /** Pending: triggers manual withdraw. */
  onWithdraw?: (profileUrl: string) => void;
  /** Accepted: jump to DMs tab + open this thread. */
  onDM?: (profileUrl: string) => void;
  /** Withdrawn: re-queue the invite for sending. */
  onResend?: (profileUrl: string) => void;
  /** Withdraw button is mid-flight — disable to avoid double-submit. */
  withdrawing?: boolean;
}

function daysSince(iso?: string): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export function InviteCard({
  target,
  onWithdraw,
  onDM,
  onResend,
  withdrawing,
}: Props) {
  const ageDays = daysSince(target.firstSeenPendingAt);
  const safeProfile = safeExternalHref(target.profileUrl, LINKEDIN_HOSTS);
  return (
    <div className="border-2 border-ink bg-surface p-3 flex items-start gap-3 shadow-brut-sm">
      {safeProfile ? (
        <a
          href={safeProfile}
          target="_blank"
          rel="noopener noreferrer"
          title={`Open ${target.name} on LinkedIn`}
          className="flex-shrink-0 inline-flex items-center justify-center w-10 h-10 border-2 border-ink bg-surface-2 font-mono text-xs font-bold text-ink hover:bg-accent hover:text-white"
        >
          {initials(target.name)}
        </a>
      ) : (
        <span
          title="profileUrl rejected by LinkedIn host allowlist"
          className="flex-shrink-0 inline-flex items-center justify-center w-10 h-10 border-2 border-warn bg-surface-2 font-mono text-xs font-bold text-warn"
        >
          {initials(target.name)}
        </span>
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline justify-between gap-2">
          {safeProfile ? (
            <a
              href={safeProfile}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-sm font-bold text-ink truncate hover:underline"
            >
              {target.name}
            </a>
          ) : (
            <span className="font-mono text-sm font-bold text-ink truncate">
              {target.name}
            </span>
          )}
          {ageDays !== null && (
            <span
              className={cn(
                "font-mono text-[10px] uppercase tracking-wider",
                ageDays >= 21 ? "text-err" : "text-ink-mute",
              )}
            >
              {ageDays}d
            </span>
          )}
        </div>
        {target.role && (
          <div className="font-mono text-xs text-ink-mute truncate">
            {target.role}
          </div>
        )}
        <div className="mt-2 flex items-center gap-2">
          {target.lastStatus === "pending" && onWithdraw && (
            <button
              type="button"
              data-action="withdraw"
              disabled={withdrawing}
              onClick={() => onWithdraw(target.profileUrl)}
              className="px-2 py-1 border-2 border-ink bg-surface text-ink font-mono text-[10px] font-bold uppercase tracking-wider hover:bg-err hover:text-white disabled:opacity-50"
            >
              {withdrawing ? "Withdrawing…" : "Withdraw"}
            </button>
          )}
          {target.lastStatus === "accepted" && onDM && (
            <button
              type="button"
              data-action="dm"
              onClick={() => onDM(target.profileUrl)}
              className="px-2 py-1 border-2 border-ink bg-accent text-white font-mono text-[10px] font-bold uppercase tracking-wider"
            >
              DM
            </button>
          )}
          {target.lastStatus === "withdrawn" && (
            <button
              type="button"
              data-action="resend"
              disabled={!onResend}
              onClick={() => onResend?.(target.profileUrl)}
              className="px-2 py-1 border-2 border-ink bg-surface text-ink font-mono text-[10px] font-bold uppercase tracking-wider hover:bg-accent hover:text-white disabled:opacity-50"
            >
              Resend
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
