"use client";
import * as React from "react";
import { Button, Textarea } from "@/components/ui/primitives";

const POST_MAX = 3000;

export function PostCompose() {
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState<string | null>(null);

  async function submit() {
    if (!text.trim() || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const r = await fetch("/api/linkedin/post", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        ok?: boolean;
        postedUrl?: string;
        error?: string;
      };
      if (!r.ok || j.ok === false) {
        setStatus(`Post failed: ${j.error ?? `status ${r.status}`}`);
        return;
      }
      setStatus(j.postedUrl ? `Posted: ${j.postedUrl}` : "Posted.");
      setText("");
    } catch (err) {
      setStatus(`Post failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button
        size="sm"
        variant="ghost"
        data-testid="post-compose-open"
        onClick={() => setOpen(true)}
      >
        Compose post
      </Button>
    );
  }

  return (
    <div
      data-testid="post-compose-panel"
      className="bg-surface border-2 border-ink shadow-brut p-4 mt-3"
    >
      <div className="flex items-center justify-between mb-2">
        <div className="font-bold text-ink">Compose LinkedIn post</div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setOpen(false);
            setStatus(null);
          }}
        >
          Close
        </Button>
      </div>
      {status ? (
        <div className="border border-ink bg-surface-2 px-3 py-2 font-mono text-[11px] mb-2 text-ink-soft">
          {status}
        </div>
      ) : null}
      <Textarea
        rows={6}
        placeholder="Share an update with your LinkedIn feed…"
        value={text}
        maxLength={POST_MAX}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="flex justify-between items-center mt-2">
        <span className="font-mono text-[11px] text-ink-soft">
          {text.length} / {POST_MAX}
        </span>
        <Button
          size="sm"
          variant="primary"
          onClick={() => void submit()}
          disabled={busy || !text.trim()}
        >
          {busy ? "Posting…" : "Post to feed"}
        </Button>
      </div>
    </div>
  );
}
