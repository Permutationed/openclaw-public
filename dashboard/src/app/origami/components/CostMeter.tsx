"use client";

import * as React from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/primitives";
import type { CostEvent, CostStep } from "@/lib/origami/types";

const STEP_ORDER: CostStep[] = [
  "plan",
  "company_discovery",
  "person_discovery",
  "email_discovery",
  "cross_verify",
  "domain_head",
  "audit",
  "fit_scoring",
];

const STEP_LABEL: Record<CostStep, string> = {
  plan: "Plan",
  company_discovery: "Discover companies",
  person_discovery: "Find people",
  email_discovery: "Find emails",
  cross_verify: "Cross-verify",
  domain_head: "Domain HEAD",
  audit: "Audit",
  fit_scoring: "Fit score",
};

export function CostMeter({ totalUsd, costEvents }: { totalUsd: number; costEvents: CostEvent[] }) {
  const byStep = React.useMemo(() => {
    const m = new Map<CostStep, { count: number; usd: number }>();
    for (const c of costEvents) {
      const cur = m.get(c.step) ?? { count: 0, usd: 0 };
      cur.count += 1;
      cur.usd += c.costUsd;
      m.set(c.step, cur);
    }
    return m;
  }, [costEvents]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Cost — ${totalUsd.toFixed(4)}</CardTitle>
        <span className="font-mono text-xs text-ink-mute">{costEvents.length} events</span>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 font-mono text-xs">
          {STEP_ORDER.map((step) => {
            const bucket = byStep.get(step);
            return (
              <div key={step} className="border-2 border-ink bg-surface px-2 py-1.5 shadow-brut-sm">
                <div className="uppercase tracking-wider text-ink-mute">{STEP_LABEL[step]}</div>
                <div className="tabular-nums">${(bucket?.usd ?? 0).toFixed(4)}</div>
                <div className="text-ink-mute">×{bucket?.count ?? 0}</div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
