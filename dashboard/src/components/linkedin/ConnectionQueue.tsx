import { Panel, PanelHeader } from "@/components/ui/Panel";
import {
  ConnectionRequestRow,
  type ConnectionRequestData,
} from "./ConnectionRequestRow";

export type ConnectionQueueProps = {
  requests: ConnectionRequestData[];
  daily: { used: number; max?: number | null };
};

export function ConnectionQueue({ requests, daily }: ConnectionQueueProps) {
  const max = daily.max;
  const hasMax = typeof max === "number" && Number.isFinite(max) && max > 0;
  const atMax = hasMax && daily.used >= max;
  return (
    <Panel>
      <PanelHeader
        title="Connection requests · queue"
        action={
          <span className="font-mono text-[11px] text-ink-soft">
            {hasMax ? `${daily.used} / ${max} daily` : `${daily.used} today`}
          </span>
        }
      />
      <div>
        {requests.length === 0 ? (
          <div className="px-4 py-6 font-mono text-xs text-ink-mute">
            Queue empty.
          </div>
        ) : (
          requests.map((r) => (
            <ConnectionRequestRow
              key={r.id}
              request={r}
              disabled={atMax}
            />
          ))
        )}
      </div>
    </Panel>
  );
}
