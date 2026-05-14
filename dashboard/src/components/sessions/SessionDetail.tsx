"use client";
import { Pill } from "@/components/ui/Pill";
import { Button } from "@/components/ui/primitives";
import { Transcript, type TranscriptTurn } from "./Transcript";

export type SessionDetailMeta = {
  id: string;
  channel?: string;
  started?: string;
  duration?: string;
  cost?: string;
};

export type SessionDetailData = {
  title: string;
  meta: SessionDetailMeta;
  status?: { label: string; tone?: "ok" | "warn" | "err" | "default" };
  turnCount?: number;
  tags?: string[];
  turns: TranscriptTurn[];
};

export type SessionDetailProps = {
  session: SessionDetailData | null;
  loading?: boolean;
  onViewRaw?: () => void;
  onReplay?: () => void;
  onPromote?: () => void;
  onContinue?: () => void;
};

export function SessionDetail({
  session,
  loading,
  onViewRaw,
  onReplay,
  onPromote,
  onContinue,
}: SessionDetailProps) {
  if (!session) {
    return (
      <div className="px-7 py-6 font-mono text-xs text-ink-mute">
        {loading ? "Loading session…" : "Select a session to view details."}
      </div>
    );
  }

  const m = session.meta;

  return (
    <div className="min-w-0 px-7 py-6">
      <h2 className="break-words text-2xl font-extrabold tracking-tight text-ink mb-1.5">
        {session.title}
      </h2>
      <div className="flex flex-wrap gap-5 font-mono text-[11px] text-ink-soft mb-4">
        <span>
          id <b className="text-ink">{m.id}</b>
        </span>
        {m.channel ? (
          <span>
            channel <b className="text-ink">{m.channel}</b>
          </span>
        ) : null}
        {m.started ? (
          <span>
            started <b className="text-ink">{m.started}</b>
          </span>
        ) : null}
        {m.duration ? (
          <span>
            duration <b className="text-ink">{m.duration}</b>
          </span>
        ) : null}
        {m.cost ? (
          <span>
            cost <b className="text-ink">{m.cost}</b>
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2 mb-4">
        {session.status ? (
          <Pill variant={session.status.tone ?? "default"}>
            {session.status.label}
          </Pill>
        ) : null}
        {typeof session.turnCount === "number" ? (
          <Pill>{session.turnCount} turns</Pill>
        ) : null}
        {(session.tags ?? []).map((t) => (
          <Pill key={t} variant="accent">
            {t}
          </Pill>
        ))}
      </div>
      <Transcript
        turns={session.turns}
        emptyText={loading ? "Loading transcript…" : "No events recorded."}
      />
      <div className="flex flex-wrap gap-2 mt-4">
        <Button size="sm" onClick={onViewRaw}>
          View raw JSON
        </Button>
        <Button size="sm" onClick={onReplay}>
          Replay session
        </Button>
        <Button size="sm" onClick={onPromote}>
          Promote to memory
        </Button>
        <Button size="sm" variant="primary" onClick={onContinue}>
          Reply / continue
        </Button>
      </div>
    </div>
  );
}
