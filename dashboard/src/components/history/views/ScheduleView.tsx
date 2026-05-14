// dashboard/src/components/history/views/ScheduleView.tsx
import { PageHeader } from "@/components/shell/PageHeader";
import { ScheduleControls } from "@/components/schedule/ScheduleControls";
import {
  ScheduleWeek,
  ScheduleLegend,
  type DayLabel,
  type TimeSlotRow,
} from "@/components/schedule/ScheduleWeek";
import type { ScheduleJob } from "@/components/schedule/ScheduleCell";
import { loadAutomationSnapshots, type AutomationSnapshot } from "@/lib/dashboard/live-data";
import { parseCronTime } from "./_helpers";

const blank: ScheduleJob[] = [];

function weekDays(): DayLabel[] {
  const today = new Date();
  const monday = new Date(today);
  const day = monday.getDay();
  const diff = (day === 0 ? -6 : 1) - day;
  monday.setDate(today.getDate() + diff);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return {
      short: d.toLocaleDateString([], { weekday: "short" }),
      date: d.toLocaleDateString([], { month: "short", day: "numeric" }),
    };
  });
}

function statusFor(auto: AutomationSnapshot): ScheduleJob["status"] {
  if (auto.entry.lastRunOk === false) return "failed";
  if (auto.entry.lastRunAt) return "completed";
  return "queued";
}

export function buildRows(autos: AutomationSnapshot[]): TimeSlotRow[] {
  const byTime = new Map<string, ScheduleJob[]>();
  for (const auto of autos) {
    if (!auto.entry.enabled) continue;
    const time = parseCronTime(auto.entry.cron) ?? "unscheduled";
    const jobs = byTime.get(time) ?? [];
    jobs.push({ name: auto.name, status: statusFor(auto) });
    byTime.set(time, jobs);
  }
  return [...byTime.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, jobs]) => ({
      time,
      cells: [jobs, blank, blank, blank, blank, blank, blank],
    }));
}

export async function ScheduleView() {
  // A failure inside loadAutomationSnapshots() must not kill the whole
  // /history?tab=schedule route. Render a degraded empty state instead.
  let automations: AutomationSnapshot[] = [];
  let loadError: string | null = null;
  try {
    automations = await loadAutomationSnapshots();
  } catch (err) {
    loadError = (err as Error).message ?? "load failed";
  }

  const enabled = automations.filter((a) => a.entry.enabled);
  const rows = buildRows(automations);

  let subtitle: string;
  if (loadError) {
    subtitle = `Could not load schedule snapshots: ${loadError}.`;
  } else if (rows.length > 0) {
    subtitle = "Cron-driven automations from the local automations config.";
  } else {
    subtitle = "No scheduled automations are configured in the local dashboard state.";
  }

  return (
    <div>
      <div className="flex flex-col gap-3 border-b-2 border-ink bg-surface-2 px-7 py-3 sm:flex-row sm:items-center sm:justify-between">
        <ScheduleControls />
      </div>
      <div className="px-7 pt-7">
        <PageHeader
          eyebrow={`${enabled.length} enabled · ${automations.length} configured`}
          title="Scheduled jobs."
          subtitle={subtitle}
        />
      </div>
      <div className="px-7 pb-7">
        <ScheduleWeek days={weekDays()} rows={rows} />
        <ScheduleLegend />
      </div>
    </div>
  );
}
