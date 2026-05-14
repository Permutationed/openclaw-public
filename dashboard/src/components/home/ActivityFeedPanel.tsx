import { Panel, PanelHeader } from "@/components/ui/Panel";

export type ActivityEvent = {
  time: string;
  actor: string;
  text: string;
  /** Optional stable id; if absent we synthesize from the payload. */
  id?: string;
};

export type ActivityFeedPanelProps = {
  events: ActivityEvent[];
};

function hashStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function eventKey(e: ActivityEvent): string {
  if (e.id) return e.id;
  return `${e.time}-${hashStr(`${e.actor}|${e.text}`)}`;
}

export function ActivityFeedPanel({ events }: ActivityFeedPanelProps) {
  return (
    <Panel>
      <PanelHeader
        title="Activity"
        action={
          <span className="font-mono text-xs text-ok uppercase tracking-wider">
            ● live
          </span>
        }
      />
      <div>
        {events.length === 0 ? (
          <div className="px-4 py-6 font-mono text-xs text-ink-mute">
            No audit events recorded yet.
          </div>
        ) : (
          events.map((e) => (
            <div
              key={eventKey(e)}
              className="px-4 py-3 border-b border-border-soft last:border-b-0 text-sm leading-snug"
            >
              <span className="font-mono text-[11px] text-ink-mute mr-2 tabular-nums">
                {e.time}
              </span>
              <span className="font-bold text-ink mr-1">{e.actor}</span>
              <span className="text-ink-soft">{e.text}</span>
            </div>
          ))
        )}
      </div>
    </Panel>
  );
}
