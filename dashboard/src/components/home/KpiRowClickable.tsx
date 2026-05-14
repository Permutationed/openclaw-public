import { KpiCardClickable } from "@/components/ui/KpiCardClickable";
import type { ClickableKpi } from "@/lib/dashboard/kpi-modes";

export function KpiRowClickable({ kpis }: { kpis: ClickableKpi[] }) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 px-7 pb-6">
      {kpis.map((k) => (
        <KpiCardClickable key={k.id} kpi={k} />
      ))}
    </div>
  );
}
