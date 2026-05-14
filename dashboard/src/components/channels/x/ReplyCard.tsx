"use client";

import { useState } from "react";
import { Button, Textarea } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
// Import from the client-safe helper, NOT @/lib/x/rules — rules.ts
// pulls in node:fs which can't be chunked into the client bundle.
import { codepointLength } from "@/lib/x/codepoint-length";
import type { ReplySuggestion } from "@/lib/x/replies";

interface ReplyCardProps {
  suggestion: ReplySuggestion;
  onChanged: () => void;
}

const CHAR_LIMIT = 280;

type Busy = "skip" | "edit" | "send" | null;

function confidenceVariant(conf: number): "ok" | "warn" | "default" {
  if (conf > 0.7) return "ok";
  if (conf >= 0.3) return "warn";
  return "default";
}

export function ReplyCard({ suggestion, onChanged }: ReplyCardProps) {
  const [editedText, setEditedText] = useState(suggestion.suggestedReply);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  const trimmed = editedText.trim();
  const isEdited = trimmed !== suggestion.suggestedReply.trim();
  // M13 next-cycle followup: count Unicode code points (matches Twitter's
  // real 280-char rule + the existing rules.ts validator) instead of
  // UTF-16 code units. The S5 fix made `overLimit` block submission, so
  // the wrong count became load-bearing — emoji-heavy replies that fit
  // Twitter's real limit were being falsely rejected.
  const overLimit = codepointLength(editedText) > CHAR_LIMIT;
  const counterClass = overLimit ? "text-warn" : "text-ink-soft";
  const initial = (suggestion.authorName?.[0] ?? suggestion.authorHandle[0] ?? "?")
    .toUpperCase();

  async function post(
    body: Record<string, unknown>,
    kind: NonNullable<Busy>,
  ): Promise<void> {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch("/api/x/replies", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!data.ok) {
        setError(data.error ?? "action failed");
        return;
      }
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  function onSkip(): void {
    void post({ action: "skip", id: suggestion.id }, "skip");
  }

  function onEditSave(): void {
    if (!isEdited || !trimmed || overLimit) return;
    void post(
      { action: "edit", id: suggestion.id, editedText: trimmed },
      "edit",
    );
  }

  function onSend(): void {
    if (overLimit) return;
    const body: Record<string, unknown> = {
      action: "send",
      id: suggestion.id,
    };
    if (isEdited && trimmed) body.editedText = trimmed;
    void post(body, "send");
  }

  return (
    <div
      data-testid="reply-card"
      className="flex flex-col gap-2 border-2 border-ink bg-surface-2 p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="flex h-6 w-6 items-center justify-center border-2 border-ink bg-surface font-mono text-[11px] font-bold text-ink"
        >
          {initial}
        </span>
        <a
          data-testid="reply-author-link"
          href={`https://x.com/${suggestion.authorHandle}`}
          target="_blank"
          rel="noreferrer noopener"
          className="font-mono text-[11px] font-bold text-ink underline"
        >
          @{suggestion.authorHandle}
        </a>
        <Pill variant="info">X</Pill>
        <Pill
          data-testid="reply-confidence-pill"
          variant={confidenceVariant(suggestion.confidence)}
        >
          {Math.round(suggestion.confidence * 100)}%
        </Pill>
        <Pill data-testid="reply-kb-pill" variant="default">
          {suggestion.usedKbIds.length} KB sources
        </Pill>
      </div>

      <div className="whitespace-pre-wrap break-words font-mono text-xs text-ink">
        {suggestion.originalText}
      </div>

      <Textarea
        data-testid="reply-edit-textarea"
        rows={3}
        value={editedText}
        onChange={(e) => setEditedText(e.target.value)}
        className="text-sm"
      />

      <div className="flex flex-wrap items-center gap-2">
        <span
          data-testid="reply-char-counter"
          className={`font-mono text-[11px] ${counterClass}`}
        >
          {codepointLength(editedText)}/{CHAR_LIMIT}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="reply-skip"
            disabled={!!busy}
            onClick={onSkip}
          >
            {busy === "skip" ? "Skipping…" : "Skip"}
          </Button>
          <Button
            size="sm"
            variant="default"
            data-testid="reply-edit-save"
            disabled={!!busy || !isEdited || !trimmed || overLimit}
            onClick={onEditSave}
          >
            {busy === "edit" ? "Saving…" : "Edit & save"}
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-testid="reply-send"
            disabled={!!busy || !trimmed || overLimit}
            onClick={onSend}
          >
            {busy === "send" ? "Sending…" : "Send reply"}
          </Button>
        </div>
      </div>

      {error && (
        <div className="font-mono text-[11px] text-err">{error}</div>
      )}
    </div>
  );
}
