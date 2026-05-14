"use client";
import { EmailRow, type EmailRowData } from "./EmailRow";

export type EmailListProps = {
  emails: EmailRowData[];
  selectedId: string | null;
  onSelect: (id: string) => void;
};

export function EmailList({ emails, selectedId, onSelect }: EmailListProps) {
  if (emails.length === 0) {
    return (
      <div className="px-4 py-6 font-mono text-xs text-ink-mute">
        No local email audit rows.
      </div>
    );
  }
  return (
    <div className="overflow-y-auto h-full">
      {emails.map((e) => (
        <EmailRow
          key={e.id}
          email={e}
          active={e.id === selectedId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}
