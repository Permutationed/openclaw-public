"use client";
import { SessionRow, type SessionRowData } from "./SessionRow";

export type SessionListProps = {
  sessions: SessionRowData[];
  selectedId: string | null;
  onSelect: (id: string) => void;
};

export function SessionList({
  sessions,
  selectedId,
  onSelect,
}: SessionListProps) {
  if (sessions.length === 0) {
    return (
      <div className="px-5 py-6 font-mono text-xs text-ink-mute">
        No sessions found.
      </div>
    );
  }
  return (
    <div className="overflow-y-auto h-full">
      {sessions.map((s) => (
        <SessionRow
          key={s.id}
          session={s}
          active={s.id === selectedId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}
