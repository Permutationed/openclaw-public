"use client";
import * as React from "react";
import { Pill, type PillProps } from "@/components/ui/Pill";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { TodoAction, TodoUrgency } from "@/lib/email/todo";

export interface ToDoTodayCardProps {
  actions: TodoAction[];
  loading?: boolean;
  error?: string;
  /** Called when user clicks "Generate draft" — parent posts to /api/email/draft-maker. */
  onGenerateDraft: (action: TodoAction) => Promise<void>;
  /** Called when user clicks "Send proposed times" — parent posts to /api/email/draft-maker with a calendar-grounded prompt. */
  onSendTimes?: (action: TodoAction) => Promise<void>;
  /** Called when user clicks "Review N drafts" — parent navigates or opens drawer. */
  onReviewDrafts?: (action: TodoAction) => void;
  /** "Open in Outlook" link target. Optional; if absent, button hidden. */
  onOpenInOutlook?: (action: TodoAction) => void;
}

type UrgencyVariant = NonNullable<PillProps["variant"]>;

const URGENCY_DISPLAY: Record<
  TodoUrgency,
  { label: string; variant: UrgencyVariant }
> = {
  urgent: { label: "URGENT", variant: "err" },
  today: { label: "TODAY", variant: "warn" },
  "this-week": { label: "THIS WEEK", variant: "default" },
  later: { label: "LATER", variant: "default" },
};

export function ToDoTodayCard({
  actions,
  loading = false,
  error,
  onGenerateDraft,
  onSendTimes,
  onReviewDrafts,
  onOpenInOutlook,
}: ToDoTodayCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>TO DO TODAY</CardTitle>
        <Pill variant="default">{actions.length}</Pill>
      </CardHeader>
      <CardContent>
        {error ? (
          <div
            role="alert"
            className="border-2 border-err bg-err/10 px-3 py-2 font-mono text-xs text-err"
          >
            {error}
          </div>
        ) : null}
        {loading ? (
          <p className="font-mono text-xs uppercase tracking-wider text-ink-mute">
            Loading…
          </p>
        ) : null}
        {!loading && !error && actions.length === 0 ? (
          <p className="font-mono text-xs uppercase tracking-wider text-ink-mute">
            No urgent actions right now. ✓
          </p>
        ) : null}
        {!loading && actions.length > 0 ? (
          <ul className="flex flex-col gap-4">
            {actions.map((action) => (
              <ToDoTodayItem
                key={action.id}
                action={action}
                onGenerateDraft={onGenerateDraft}
                onSendTimes={onSendTimes}
                onReviewDrafts={onReviewDrafts}
                onOpenInOutlook={onOpenInOutlook}
              />
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}

interface ToDoTodayItemProps {
  action: TodoAction;
  onGenerateDraft: (action: TodoAction) => Promise<void>;
  onSendTimes?: (action: TodoAction) => Promise<void>;
  onReviewDrafts?: (action: TodoAction) => void;
  onOpenInOutlook?: (action: TodoAction) => void;
}

function ToDoTodayItem({
  action,
  onGenerateDraft,
  onSendTimes,
  onReviewDrafts,
  onOpenInOutlook,
}: ToDoTodayItemProps) {
  const [busy, setBusy] = React.useState(false);
  const urgency = URGENCY_DISPLAY[action.urgency];
  const rankLabel = action.rank.toString().padStart(2, "0");

  const runAsync = React.useCallback(
    async (fn: (a: TodoAction) => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      try {
        await fn(action);
      } finally {
        setBusy(false);
      }
    },
    [action, busy],
  );

  const primary = renderPrimaryButton({
    action,
    busy,
    onGenerateDraft: () => runAsync(onGenerateDraft),
    onSendTimes:
      onSendTimes !== undefined ? () => runAsync(onSendTimes) : undefined,
    onReviewDrafts:
      onReviewDrafts !== undefined ? () => onReviewDrafts(action) : undefined,
  });

  return (
    <li
      data-todo-action
      data-action-id={action.id}
      className="border-2 border-ink bg-surface-2 p-3 flex flex-col gap-2"
    >
      <div className="flex items-start gap-3">
        <Pill variant="default">{rankLabel}</Pill>
        <h3 className="flex-1 font-mono text-sm font-bold text-ink">
          {action.title}
        </h3>
        <Pill data-urgency-pill variant={urgency.variant}>
          {urgency.label}
        </Pill>
      </div>
      <p
        className={cn(
          "font-mono text-[11px] uppercase tracking-wider text-ink-mute",
        )}
      >
        → to {action.toName} &lt;{action.toEmail}&gt; · from {action.fromAccount}
      </p>
      <p className="text-sm text-ink">{action.reasoning}</p>
      <div className="flex flex-wrap items-center gap-2">
        {primary}
        {onOpenInOutlook ? (
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={() => onOpenInOutlook(action)}
          >
            Open in Outlook
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function renderPrimaryButton(args: {
  action: TodoAction;
  busy: boolean;
  onGenerateDraft: () => void;
  onSendTimes?: () => void;
  onReviewDrafts?: () => void;
}): React.ReactNode {
  const { action, busy, onGenerateDraft, onSendTimes, onReviewDrafts } = args;
  switch (action.suggestedAction) {
    case "send-times":
      if (!onSendTimes) return null;
      return (
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy}
          aria-busy={busy}
          onClick={onSendTimes}
        >
          Send proposed times
        </Button>
      );
    case "review-drafts":
      if (!onReviewDrafts) return null;
      return (
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={onReviewDrafts}
        >
          Review drafts
        </Button>
      );
    case "draft-reply":
    default:
      return (
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy}
          aria-busy={busy}
          onClick={onGenerateDraft}
        >
          Generate draft
        </Button>
      );
  }
}
