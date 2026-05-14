import { Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { Tweet, type TweetData } from "./Tweet";

export type ThreadBuilderProps = {
  title: string;
  status?: string;
  statusVariant?: "warn" | "ok" | "err" | "info" | "default" | "accent";
  tweets: TweetData[];
  onRegenerateHook?: () => void;
  onAddReply?: () => void;
  onSaveDraft?: () => void;
  onSchedule?: () => void;
};

export function ThreadBuilder({
  title,
  status = "unscheduled",
  statusVariant = "warn",
  tweets,
  onRegenerateHook,
  onAddReply,
  onSaveDraft,
  onSchedule,
}: ThreadBuilderProps) {
  return (
    <div className="bg-surface border-2 border-ink shadow-brut p-[18px]">
      <div className="flex items-center justify-between mb-3.5">
        <h3 className="text-lg font-extrabold text-ink leading-tight">
          {title}
        </h3>
        <Pill variant={statusVariant}>{status}</Pill>
      </div>
      <div>
        {tweets.length === 0 ? (
          <div className="border border-border-soft bg-surface-2 px-3 py-6 font-mono text-xs text-ink-mute">
            No local X draft is selected.
          </div>
        ) : (
          tweets.map((t) => (
            <Tweet key={t.n} tweet={t} />
          ))
        )}
      </div>
      {tweets.length > 0 ? (
        <div className="flex flex-wrap gap-2 mt-3.5">
          <Button size="sm" onClick={onRegenerateHook}>
            Regenerate hook
          </Button>
          <Button size="sm" onClick={onAddReply}>
            Add reply
          </Button>
          <Button size="sm" onClick={onSaveDraft}>
            Save draft
          </Button>
          <Button size="sm" variant="primary" onClick={onSchedule}>
            Schedule
          </Button>
        </div>
      ) : null}
    </div>
  );
}
