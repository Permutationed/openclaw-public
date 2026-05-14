"use client";
import * as React from "react";
import { Pill } from "@/components/ui/Pill";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Button,
  Textarea,
} from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import type { DraftResponse } from "@/lib/email/draft-maker";

export interface DraftMakerCardProps {
  /** Parent owns the network call. Returns the draft so the card can clear loading. */
  onDraft: (req: { prompt: string }) => Promise<DraftResponse>;
  /** Optional initial textarea value (e.g. when ToDoTodayCard pre-loads). */
  initialPrompt?: string;
  /**
   * Status pill text. Defaults to a summary of live providers. Pass null/empty
   * to hide the pill.
   */
  statusLabel?: string;
}

const DEFAULT_STATUS_LABEL = "Hyper · Outlook · Calendar all live";

const SUGGESTIONS = [
  "Reply to my newest investor email",
  "Schedule a call with whoever wrote me last",
  "Decline politely to the next meeting request",
];

export function DraftMakerCard({
  onDraft,
  initialPrompt = "",
  statusLabel,
}: DraftMakerCardProps) {
  const [prompt, setPrompt] = React.useState(initialPrompt);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Keep the textarea in sync if the parent later supplies a new initialPrompt
  // (e.g. user clicked a To-Do card while the maker was idle/empty).
  const lastInitial = React.useRef(initialPrompt);
  React.useEffect(() => {
    if (initialPrompt !== lastInitial.current) {
      lastInitial.current = initialPrompt;
      // Only overwrite if the user hasn't been typing into an empty card.
      setPrompt(initialPrompt);
    }
  }, [initialPrompt]);

  const submit = React.useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      setLoading(true);
      setError(null);
      try {
        await onDraft({ prompt: trimmed });
      } catch (err) {
        setError((err as Error).message || "draft generation failed");
      } finally {
        setLoading(false);
      }
    },
    [onDraft],
  );

  const handleSubmit = React.useCallback(
    (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      void submit(prompt);
    },
    [prompt, submit],
  );

  const pickSuggestion = React.useCallback(
    (text: string) => {
      setPrompt(text);
      void submit(text);
    },
    [submit],
  );

  const trimmed = prompt.trim();
  const disabled = loading || trimmed.length === 0;
  const label = statusLabel ?? DEFAULT_STATUS_LABEL;

  return (
    <Card>
      <CardHeader>
        <CardTitle>DRAFT MAKER</CardTitle>
        {label ? <Pill variant="ok">{label}</Pill> : null}
      </CardHeader>
      <CardContent>
        <form
          aria-label="Draft maker"
          role="form"
          onSubmit={handleSubmit}
          className="flex flex-col gap-3"
        >
          <Textarea
            aria-label="Draft prompt"
            placeholder="What kind of draft do you need?"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={loading}
            className="min-h-[120px]"
          />
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs text-ink-mute font-mono uppercase tracking-wider">
              {loading ? "Drafting…" : ""}
            </div>
            <Button
              type="submit"
              variant="primary"
              disabled={disabled}
              aria-busy={loading}
            >
              {loading ? "Drafting…" : "Make draft →"}
            </Button>
          </div>
          {error ? (
            <div
              role="alert"
              className="border-2 border-err bg-err/10 px-3 py-2 font-mono text-xs text-err"
            >
              {error}
            </div>
          ) : null}
        </form>
        <div className="mt-4 flex flex-wrap gap-2">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              data-suggestion-chip="true"
              disabled={loading}
              onClick={() => pickSuggestion(s)}
              className={cn(
                "border-2 border-ink bg-surface-2 px-3 py-1 font-mono text-[11px] uppercase tracking-wider text-ink",
                "hover:bg-surface disabled:opacity-50 disabled:pointer-events-none",
              )}
            >
              {s}
            </button>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
