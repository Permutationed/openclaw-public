import { SysMeter } from "@/components/ui/SysMeter";

export type SysStat = {
  label: string;
  // E2-7: null/undefined = "stat unavailable" → render as "—" rather than 0%.
  value: number | null;
};

export type SysRowProps = {
  stats: SysStat[];
};

export function SysRow({ stats }: SysRowProps) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 px-7 pb-7">
      {stats.map((s) => (
        <div
          key={s.label}
          className="border-2 border-ink bg-surface shadow-brut p-4"
        >
          <SysMeter label={s.label} value={s.value} />
        </div>
      ))}
    </div>
  );
}
