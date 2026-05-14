import * as React from "react";
import { KpiCard, type KpiTrend } from "@/components/ui/KpiCard";

export type HomeKpi = {
  label: string;
  value: React.ReactNode;
  delta?: string;
  trend?: KpiTrend;
};

export type KpiRowProps = {
  kpis: HomeKpi[];
};

export function KpiRow({ kpis }: KpiRowProps) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 px-7 pb-6">
      {kpis.map((k) => (
        <KpiCard
          key={k.label}
          label={k.label}
          value={k.value}
          delta={k.delta}
          trend={k.trend}
        />
      ))}
    </div>
  );
}
