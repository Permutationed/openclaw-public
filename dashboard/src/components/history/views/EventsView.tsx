import { Card } from "@/components/ui/primitives";
import { PageHeader } from "@/components/shell/PageHeader";
import { AuditRow } from "@/components/audit/AuditRow";
import { AuditFilters } from "@/components/audit/AuditFilters";
import { listEvents, countToday } from "@/server/audit";

function formatDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}
function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

export function EventsView() {
  // seedIfEmpty was dropped on main — audit DB is seeded at boot.
  const stableFixtures = process.env.OPENCLAW_E2E_STABLE_FIXTURES === "1";
  const events = stableFixtures ? [] : listEvents({ limit: 100 });
  const today = stableFixtures ? 0 : countToday();
  const initial = events.slice(0, 10);
  const oldest = initial.length ? formatTime(initial[initial.length - 1].ts) : "—";
  const newest = initial.length ? formatTime(initial[0].ts) : "—";
  const eyebrow = `${formatDate(new Date())} · ${today} events`;

  return (
    <div>
      <div className="flex items-center justify-end border-b-2 border-ink bg-surface-2 px-7 py-3">
        <AuditFilters />
      </div>
      <div className="px-7 pt-7">
        <PageHeader
          eyebrow={eyebrow}
          title="Audit timeline."
          subtitle="Every fact write, message send, agent run. Sorted, searchable, replayable. Compliance-ready."
        />
      </div>
      <div className="px-7 pb-7">
        <Card className="p-4.5">
          {initial.length === 0 ? (
            <div className="font-mono text-sm text-ink-mute py-6 text-center">
              audit log is empty
            </div>
          ) : (
            initial.map((e) => <AuditRow key={e.id} event={e} />)
          )}
        </Card>
        <div className="font-mono text-xs text-ink-soft mt-2.5 flex justify-between">
          <span>
            showing {initial.length} of {events.length} · oldest {oldest} · newest {newest}
          </span>
          <span className="text-ink-mute">load 50 more ↓</span>
        </div>
      </div>
    </div>
  );
}
