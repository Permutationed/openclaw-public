"use client";
import { cn } from "@/lib/utils";

export type TranscriptTurn = {
  time: string;
  role: "user" | "claw" | string;
  text: string;
};

export type TranscriptProps = {
  turns: TranscriptTurn[];
  emptyText?: string;
};

function roleClass(role: string): string {
  if (role === "user") return "text-info font-bold";
  if (role === "claw" || role === "agent" || role === "assistant")
    return "text-accent font-bold";
  return "text-ink font-bold";
}

export function Transcript({ turns, emptyText }: TranscriptProps) {
  if (turns.length === 0) {
    return (
      <div className="bg-surface-2 border-2 border-ink p-4 font-mono text-xs leading-relaxed text-ink-mute">
        {emptyText ?? "No transcript yet."}
      </div>
    );
  }
  return (
    <div
      aria-label="Transcript turns"
      className="bg-surface-2 border-2 border-ink p-4 font-mono text-xs leading-relaxed max-h-80 overflow-y-auto"
      tabIndex={0}
    >
      {turns.map((t, i) => (
        <div key={i} className="mb-1.5">
          <span className="text-ink-mute">[{t.time}]</span>{" "}
          <span className={cn(roleClass(t.role))}>{t.role}</span>
          <span className="text-ink-soft">: </span>
          <span className="text-ink whitespace-pre-wrap break-words">
            {t.text}
          </span>
        </div>
      ))}
    </div>
  );
}
