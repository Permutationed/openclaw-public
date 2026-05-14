"use client";
import * as React from "react";
import { Button } from "@/components/ui/primitives";
import { PageHeader } from "@/components/shell/PageHeader";
import { KanbanColumn } from "@/components/actions/KanbanColumn";
import { ActionCard, type ActionCardData } from "@/components/actions/ActionCard";
import { ApprovalBar } from "@/components/actions/ApprovalBar";
import { useApprovalShortcuts } from "@/components/actions/useApprovalShortcuts";
import { ActionRunModal } from "@/components/ActionRunModal";

export type ActionBucket = "awaiting" | "inflight" | "done" | "failed";

export type ActionItem = ActionCardData & {
  bucket: ActionBucket;
};

export function ActionsBoard({ items }: { items: ActionItem[] }) {
  const awaiting = items.filter((i) => i.bucket === "awaiting");
  const inflight = items.filter((i) => i.bucket === "inflight");
  const done = items.filter((i) => i.bucket === "done");
  const failed = items.filter((i) => i.bucket === "failed");

  const navOrder = React.useMemo(
    () => [...awaiting, ...inflight, ...done, ...failed],
    [awaiting, inflight, done, failed],
  );

  const [selectedId, setSelectedId] = React.useState<string | null>(
    awaiting[0]?.id ?? items[0]?.id ?? null,
  );

  React.useEffect(() => {
    if (selectedId && navOrder.some((i) => i.id === selectedId)) return;
    setSelectedId(navOrder[0]?.id ?? null);
  }, [navOrder, selectedId]);

  const move = React.useCallback(
    (delta: 1 | -1) => {
      if (navOrder.length === 0) return;
      const idx = navOrder.findIndex((i) => i.id === selectedId);
      const next =
        idx < 0
          ? 0
          : (idx + delta + navOrder.length) % navOrder.length;
      setSelectedId(navOrder[next].id);
    },
    [navOrder, selectedId],
  );

  const selected = navOrder.find((i) => i.id === selectedId) ?? null;
  // previously every approval shortcut except next/prev was
  // wired to a no-op while ApprovalBar advertised them. Push the keys
  // through to a router that emits a console event so the shortcut
  // visibly does *something* when the underlying surface doesn't yet
  // support the action. Real wiring lives in the actions backend.
  const selectedIdForLog = selected?.id ?? "<no selection>";
  const announce = React.useCallback((label: string) => {
    if (typeof window === "undefined") return;
    console.info(`[actions] shortcut: ${label} (no handler wired yet for ${selectedIdForLog})`);
  }, [selectedIdForLog]);

  useApprovalShortcuts({
    next: () => move(1),
    prev: () => move(-1),
    approve: () => announce("approve"),
    reject: () => announce("reject"),
    edit: () => announce("edit"),
    defer: () => announce("defer"),
    help: () => announce("help"),
  });
  const [newActionOpen, setNewActionOpen] = React.useState(false);

  return (
    <div className="bg-surface-2 min-h-full flex flex-col">
      <div className="flex items-center justify-between border-b-2 border-ink bg-surface-2 px-7 py-3.5">
        <div className="text-sm text-ink-soft">
          workspace / <span className="text-ink font-bold">Actions</span>
        </div>
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-ink-mute">
            {awaiting.length} awaiting · {inflight.length} in flight ·{" "}
            {done.length} done
          </span>
          <Button
            size="sm"
            disabled
            title="Bulk approval is disabled so each outbound action stays explicitly reviewed."
          >
            Bulk approve
          </Button>
          <Button
            size="sm"
            variant="primary"
            aria-expanded={newActionOpen}
            onClick={() => setNewActionOpen(true)}
          >
            + New action
          </Button>
        </div>
      </div>

      <div className="px-7 pt-8 pb-3">
        <PageHeader
          eyebrow={`queue · ${awaiting.length} open`}
          title="What does Claw need from you?"
          subtitle={
            <>
              Approval bridge rows from the local queue. Use{" "}
              <kbd className="font-mono px-1.5 py-0.5 border border-ink bg-surface text-[11px]">
                j/k
              </kbd>{" "}
              to navigate.
            </>
          }
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5 px-7 pb-7">
        <KanbanColumn title="Awaiting Approval" count={awaiting.length}>
          <Cards items={awaiting} selectedId={selectedId} onSelect={setSelectedId} />
        </KanbanColumn>
        <KanbanColumn title="In Flight" count={inflight.length}>
          <Cards items={inflight} selectedId={selectedId} onSelect={setSelectedId} />
        </KanbanColumn>
        <KanbanColumn title="Done" count={done.length} tone="ok">
          <Cards items={done} selectedId={selectedId} onSelect={setSelectedId} />
        </KanbanColumn>
        <KanbanColumn title="Failed" count={failed.length} tone="err">
          <Cards items={failed} selectedId={selectedId} onSelect={setSelectedId} />
        </KanbanColumn>
      </div>

      <div className="flex-1" />
      <ApprovalBar selectedSubject={selected?.subject} />
      <ActionRunModal
        open={newActionOpen}
        onClose={() => setNewActionOpen(false)}
        actionType="claude"
      />
    </div>
  );
}

function Cards({
  items,
  selectedId,
  onSelect,
}: {
  items: ActionItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  if (items.length === 0) {
    return (
      <div className="px-2 py-4 font-mono text-xs text-ink-mute">
        No rows.
      </div>
    );
  }
  return (
    <>
      {items.map((c) => (
        <ActionCard
          key={c.id}
          card={c}
          selected={c.id === selectedId}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}
