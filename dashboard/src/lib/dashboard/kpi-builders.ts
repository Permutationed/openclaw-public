import type { ClickableKpi } from "@/lib/dashboard/kpi-modes";
import { DAILY_CAP_USD } from "@/lib/leads/cost-ledger";

export type BuilderInput = {
  cost: {
    last24h: { usd: number; count: number };
    last7d:  { usd: number; count: number };
    last30d: { usd: number; count: number };
    total:   { usd: number; count: number };
  };
  email: { toReply: number; sent24h: number; sentTotal: number; hitRatePct: number };
  linkedin: { toHandle: number; pending: number; sent24h: number; acceptRatePct: number };
  code: { locAdded: number; locDeleted: number; commits24h: number; prsMerged7d: number; streakDays: number };
};

const fmtUsd = (n: number) =>
  n >= 100 ? `$${Math.round(n).toLocaleString()}` : `$${n.toFixed(2)}`;
const fmtNum = (n: number) => n.toLocaleString();
const fmtSigned = (added: number, _deleted: number) =>
  `+${added.toLocaleString()}`;

export function buildClickableKpis(input: BuilderInput): ClickableKpi[] {
  const c = input.cost;
  const cap = DAILY_CAP_USD;

  const apiCost: ClickableKpi = {
    id: "api-cost",
    href: "/settings?tab=advanced#auto-deploy",
    modes: [
      {
        mode: "24H", label: "api cost",
        value: fmtUsd(c.last24h.usd),
        delta: `${Math.round((c.last24h.usd / cap) * 100)}% of $${cap} cap`,
        trend: c.last24h.usd > cap * 0.5 ? "down" : "flat",
      },
      { mode: "WEEK",  label: "api cost", value: fmtUsd(c.last7d.usd),  delta: `${c.last7d.count} calls`, trend: "flat" },
      { mode: "MONTH", label: "api cost", value: fmtUsd(c.last30d.usd), delta: `run rate ~ ${fmtUsd(c.last30d.usd)}/mo`, trend: "flat" },
      { mode: "TOTAL", label: "api cost", value: fmtUsd(c.total.usd),   delta: `${fmtNum(c.total.count)} total calls`, trend: "flat" },
    ],
  };

  const emails: ClickableKpi = {
    id: "emails",
    href: "/email",
    modes: [
      { mode: "TO REPLY",   label: "emails", value: fmtNum(input.email.toReply),   delta: "awaiting your reply",  trend: input.email.toReply > 0 ? "up" : "flat" },
      { mode: "SENT · 24H", label: "emails", value: fmtNum(input.email.sent24h),   delta: "sent in last 24h",     trend: "up" },
      { mode: "SENT TOTAL", label: "emails", value: fmtNum(input.email.sentTotal), delta: "all-time",             trend: "flat" },
      { mode: "HIT RATE",   label: "emails", value: `${input.email.hitRatePct}%`,  delta: "reply rate · 7d avg",  trend: "flat" },
    ],
  };

  const linkedin: ClickableKpi = {
    id: "linkedin",
    href: "/linkedin",
    modes: [
      { mode: "TO HANDLE",   label: "linkedin", value: fmtNum(input.linkedin.toHandle),   delta: "awaiting your reply",     trend: input.linkedin.toHandle > 0 ? "up" : "flat" },
      { mode: "PENDING",     label: "linkedin", value: fmtNum(input.linkedin.pending),    delta: "connects awaiting accept", trend: "flat" },
      { mode: "SENT",        label: "linkedin", value: fmtNum(input.linkedin.sent24h),    delta: "connects sent · 24h",     trend: "up" },
      { mode: "ACCEPT RATE", label: "linkedin", value: `${input.linkedin.acceptRatePct}%`, delta: "7d avg",                  trend: "flat" },
    ],
  };

  const code: ClickableKpi = {
    id: "code-shipped",
    href: "/history",
    modes: [
      { mode: "LOC · 24H",     label: "code shipped", value: fmtSigned(input.code.locAdded, input.code.locDeleted), delta: `−${fmtNum(input.code.locDeleted)} deleted`, trend: "up" },
      { mode: "COMMITS · 24H", label: "code shipped", value: fmtNum(input.code.commits24h), delta: "current repo",   trend: "up" },
      { mode: "PRs · 7D",      label: "code shipped", value: fmtNum(input.code.prsMerged7d), delta: "merged",         trend: "up" },
      { mode: "STREAK",        label: "code shipped", value: `${input.code.streakDays}d`,    delta: "consecutive shipping days", trend: "flat" },
    ],
  };

  return [apiCost, emails, linkedin, code];
}
