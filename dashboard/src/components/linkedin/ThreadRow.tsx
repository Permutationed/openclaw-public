import { Pill, type PillProps } from "@/components/ui/Pill";
import { Avatar } from "./Avatar";

export type ThreadStatus = "warm" | "reply due" | "stalled" | "peer";

export type ThreadRowData = {
  id: string;
  initials: string;
  name: string;
  role: string;
  preview: string;
  status: ThreadStatus;
};

const STATUS_VARIANT: Record<ThreadStatus, PillProps["variant"]> = {
  warm: "ok",
  "reply due": "warn",
  stalled: "err",
  peer: "default",
};

export function ThreadRow({ thread }: { thread: ThreadRowData }) {
  return (
    <div className="grid grid-cols-[40px_1fr_auto] gap-3 py-3 px-4 border-b border-border-soft items-center last:border-b-0">
      <Avatar initials={thread.initials} />
      <div className="min-w-0">
        <div className="text-[13px] font-bold text-ink truncate">
          {thread.name}
        </div>
        <div className="font-mono text-[11px] text-ink-mute truncate">
          {thread.role}
        </div>
        <div className="text-xs text-ink-soft truncate mt-0.5">
          {thread.preview}
        </div>
      </div>
      <Pill variant={STATUS_VARIANT[thread.status]}>{thread.status}</Pill>
    </div>
  );
}
