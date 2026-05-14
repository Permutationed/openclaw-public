import { Panel, PanelHeader } from "@/components/ui/Panel";
import { ThreadRow, type ThreadRowData } from "./ThreadRow";

export type ThreadListProps = {
  threads: ThreadRowData[];
  totalOpen?: number;
};

export function ThreadList({ threads, totalOpen }: ThreadListProps) {
  return (
    <Panel>
      <PanelHeader
        title="Active threads"
        action={
          <span className="font-mono text-[11px] text-ink-soft">
            {totalOpen ?? threads.length} open
          </span>
        }
      />
      <div>
        {threads.length === 0 ? (
          <div className="px-4 py-6 font-mono text-xs text-ink-mute">
            No active threads.
          </div>
        ) : (
          threads.map((t) => <ThreadRow key={t.id} thread={t} />)
        )}
      </div>
    </Panel>
  );
}
