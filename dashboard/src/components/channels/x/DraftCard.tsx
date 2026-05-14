"use client";

import { useEffect, useState } from "react";
import { Button, Textarea } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { Draft } from "@/lib/x-likes/types";

type ApproveAction =
  | { action: "approve"; priority?: "now" }
  | { action: "edit-and-approve"; editedText: string }
  | { action: "reject" };

interface DraftCardProps {
  draft: Draft;
  onChanged: () => void;
}

// Window during which a second tap on Post now actually publishes. After this
// elapses the button reverts to the un-armed state so an accidental tap that
// the user walked away from doesn't get committed by a later return.
const POST_NOW_CONFIRM_MS = 3000;

export function DraftCard({ draft, onChanged }: DraftCardProps) {
  const [busy, setBusy] = useState<null | "approve" | "post-now" | "skip" | "edit">(null);
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState(draft.text);
  const [error, setError] = useState<string | null>(null);
  const [postNowConfirming, setPostNowConfirming] = useState(false);

  useEffect(() => {
    if (!postNowConfirming) return;
    const t = setTimeout(() => setPostNowConfirming(false), POST_NOW_CONFIRM_MS);
    return () => clearTimeout(t);
  }, [postNowConfirming]);

  // Non-pending → compact recent-post / outcome row. The composer/queue tab
  // owns the layout; cards in the "recent posts" column render this branch.
  if (draft.status !== "pending") {
    return <RecentPostRow draft={draft} />;
  }

  async function send(payload: ApproveAction, kind: "approve" | "post-now" | "skip" | "edit") {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch("/api/x-likes/drafts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: draft.id, ...payload }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        outcome?: { message?: string };
      };
      if (!data.ok) {
        setError(data.outcome?.message ?? data.error ?? "action failed");
        return;
      }
      if (kind === "edit") setEditing(false);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      data-testid="draft-card"
      className="flex flex-col gap-2 border-2 border-ink bg-surface-2 p-3"
    >
      {editing ? (
        <>
          <Textarea
            data-testid="draft-edit-textarea"
            rows={3}
            value={editedText}
            onChange={(e) => setEditedText(e.target.value)}
            className="text-sm"
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-ink-soft">
              {editedText.length}/280
            </span>
            <div className="ml-auto flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy}
                onClick={() => {
                  setEditing(false);
                  setEditedText(draft.text);
                }}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-testid="draft-save-edits"
                disabled={!!busy || !editedText.trim()}
                onClick={() =>
                  send(
                    { action: "edit-and-approve", editedText: editedText.trim() },
                    "edit",
                  )
                }
              >
                {busy === "edit" ? "Saving…" : "Save edits"}
              </Button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="whitespace-pre-wrap break-words font-mono text-xs text-ink">
            {draft.text}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-ink-soft">
              {draft.text.length}/280
            </span>
            <div className="ml-auto flex flex-wrap gap-1">
              <Button
                size="sm"
                variant="ghost"
                data-testid="draft-edit"
                disabled={!!busy}
                onClick={() => {
                  setEditedText(draft.text);
                  setEditing(true);
                }}
              >
                Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="draft-skip"
                disabled={!!busy}
                onClick={() => send({ action: "reject" }, "skip")}
              >
                {busy === "skip" ? "Skipping…" : "Skip"}
              </Button>
              <Button
                size="sm"
                data-testid="draft-post-now"
                disabled={!!busy}
                title={
                  postNowConfirming
                    ? "Tap again to publish to X immediately"
                    : "Bypass pacer — send immediately (two-tap to confirm)"
                }
                className={
                  postNowConfirming
                    ? "bg-warn text-ink shadow-brut"
                    : "bg-accent text-accent-fg shadow-brut"
                }
                onClick={() => {
                  if (busy === "post-now") return;
                  if (!postNowConfirming) {
                    setPostNowConfirming(true);
                    setError(null);
                    return;
                  }
                  setPostNowConfirming(false);
                  send({ action: "approve", priority: "now" }, "post-now");
                }}
              >
                {busy === "post-now"
                  ? "Posting…"
                  : postNowConfirming
                    ? "Tap again to publish"
                    : "Post now"}
              </Button>
              <Button
                size="sm"
                data-testid="draft-approve"
                disabled={!!busy}
                title="Approve — uses scheduled pacer"
                className="bg-ok text-white shadow-brut"
                onClick={() => send({ action: "approve" }, "approve")}
              >
                {busy === "approve" ? "Approving…" : "Approve"}
              </Button>
            </div>
          </div>
        </>
      )}
      {error && (
        <div className="font-mono text-[11px] text-err">{error}</div>
      )}
    </div>
  );
}

function RecentPostRow({ draft }: { draft: Draft }) {
  const display = draft.editedText ?? draft.text;
  const ts = formatTimestamp(draft);
  const tone =
    draft.status === "sent"
      ? "text-ink"
      : draft.status === "error"
        ? "text-err"
        : "text-ink-soft";
  const variant =
    draft.status === "sent"
      ? "ok"
      : draft.status === "error"
        ? "err"
        : draft.status === "rejected"
          ? "default"
          : "info";
  return (
    <div
      data-testid="draft-card-compact"
      className={`flex items-baseline gap-2 border-2 border-ink bg-surface-2 px-3 py-2 text-sm ${tone}`}
    >
      <Pill variant={variant}>{draft.status}</Pill>
      <span className="line-clamp-1 flex-1 font-mono text-xs">
        {truncate(display, 120)}
      </span>
      {ts && (
        <span className="ml-auto whitespace-nowrap font-mono text-[11px] text-ink-soft">
          {ts}
        </span>
      )}
      {draft.errorMessage && (
        <span className="ml-2 max-w-xs truncate font-mono text-[10px] text-err">
          {draft.errorMessage}
        </span>
      )}
    </div>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function formatTimestamp(d: Draft): string {
  const iso = d.sentAt ?? d.rejectedAt ?? d.approvedAt ?? d.createdAt;
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}
