"use client";

export type ApprovalBarProps = {
  selectedSubject?: string;
};

// Only advertise shortcuts that are actually wired. y/n/e/d/? landed in
// the hook as console.info placeholders only — operators pressing them
// got no feedback. Re-add when a real approve/reject backend lands.
const KEYS: Array<{ key: string; label: string }> = [
  { key: "j", label: "next" },
  { key: "k", label: "prev" },
];

export function ApprovalBar({ selectedSubject }: ApprovalBarProps) {
  return (
    <div className="sticky bottom-0 z-30 bg-ink text-white py-3.5 px-7 font-mono text-xs flex flex-wrap gap-3.5 items-center">
      <span className="flex flex-wrap gap-2 items-center">
        {KEYS.map((k, i) => (
          <span key={k.key} className="flex items-center gap-1">
            <kbd className="bg-white text-ink px-1.5 py-0.5 font-mono font-bold">
              {k.key}
            </kbd>
            <span>{k.label}</span>
            {i < KEYS.length - 1 ? <span className="opacity-50">·</span> : null}
          </span>
        ))}
      </span>
      <span className="flex-1" />
      {selectedSubject ? (
        <span className="opacity-80 truncate max-w-[40%]">
          → {selectedSubject}
        </span>
      ) : null}
    </div>
  );
}
