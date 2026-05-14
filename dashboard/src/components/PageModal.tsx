"use client";
import * as React from "react";
import { Button, ScrollArea } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import type { GbrainPage } from "@/lib/gbrain";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

interface Props {
  slug: string | null;
  onClose: () => void;
}

export function PageModal({ slug, onClose }: Props) {
  const [page, setPage] = React.useState<GbrainPage | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [err, setErr] = React.useState<string | null>(null);

  // When slug becomes null we want the modal contents cleared without a fetch.
  React.useEffect(() => {
    if (!slug) setPage(null);
  }, [slug]);

  useAbortablePoll<GbrainPage | null>({
    fetcher: async (signal) => {
      if (!slug) return null;
      setLoading(true);
      setErr(null);
      const r = await fetch(`/api/kg/page?slug=${encodeURIComponent(slug)}`, {
        signal,
      });
      const j = (await r.json()) as GbrainPage & { error?: string };
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      return j;
    },
    deps: [slug],
    onSuccess: (p) => {
      if (p) setPage(p);
      setLoading(false);
    },
    onError: (e) => {
      setErr(e.message);
      setLoading(false);
    },
  });

  React.useEffect(() => {
    if (!slug) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [slug, onClose]);

  // Move focus into the dialog when it opens, then restore the previous
  // focus on close. Combined with the focus-trap sentinels below this
  // gives the dialog real modal behavior instead of the previous
  // pretend-modal where Tab could escape into the page underneath.
  const dialogRef = React.useRef<HTMLDivElement | null>(null);
  const closeBtnRef = React.useRef<HTMLButtonElement | null>(null);
  React.useEffect(() => {
    if (!slug) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const id = window.setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 0);
    return () => {
      window.clearTimeout(id);
      // E1-27: only restore focus if the originating element is still in the
      // DOM and focusable; otherwise let the browser default focus behavior
      // run rather than silently dropping focus to a no-op.
      if (
        previouslyFocused &&
        document.contains(previouslyFocused) &&
        typeof previouslyFocused.focus === "function"
      ) {
        try {
          previouslyFocused.focus();
        } catch {
          /* ignore */
        }
      }
    };
  }, [slug]);

  // E1-26: compute first/last focusable inside the dialog so the leading/
  // trailing sentinels redirect correctly. Falls back to the close button
  // when no other focusables are present.
  const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const focusFirst = React.useCallback(() => {
    const root = dialogRef.current;
    if (!root) {
      closeBtnRef.current?.focus();
      return;
    }
    const list = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    (list[0] ?? closeBtnRef.current)?.focus();
  }, []);
  const focusLast = React.useCallback(() => {
    const root = dialogRef.current;
    if (!root) {
      closeBtnRef.current?.focus();
      return;
    }
    const list = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    (list[list.length - 1] ?? closeBtnRef.current)?.focus();
  }, []);

  if (!slug) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="presentation"
    >
      <span
        tabIndex={0}
        aria-hidden="true"
        onFocus={focusLast}
      />
      <div
        ref={dialogRef}
        className="w-[min(880px,90vw)] h-[min(80vh,720px)] rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl flex flex-col"
        role="dialog"
        aria-modal="true"
        aria-labelledby="page-modal-title"
      >
        <div className="flex items-start justify-between p-4 border-b border-zinc-800">
          <div className="min-w-0">
            <div className="text-xs uppercase tracking-wider text-zinc-500">
              gbrain page
            </div>
            <h2 id="page-modal-title" className="text-zinc-100 font-mono text-sm mt-1 truncate">
              {slug}
            </h2>
            {page ? <FrontmatterChips fm={page.frontmatter} /> : null}
          </div>
          <Button ref={closeBtnRef} variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
        <ScrollArea className="flex-1 p-4">
          {loading ? (
            <div className="text-sm text-zinc-500">Loading…</div>
          ) : err ? (
            <div className="text-sm text-red-400">Error: {err}</div>
          ) : page ? (
            <pre className="text-sm text-zinc-200 whitespace-pre-wrap break-words font-sans">
              {page.markdown}
            </pre>
          ) : null}
        </ScrollArea>
      </div>
      <span
        tabIndex={0}
        aria-hidden="true"
        onFocus={focusFirst}
      />
    </div>
  );
}

function FrontmatterChips({ fm }: { fm: Record<string, unknown> }) {
  const entries = Object.entries(fm).slice(0, 8);
  if (entries.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {entries.map(([k, v]) => (
        <Pill key={k} variant="default" className="text-[10px] font-mono">
          {k}: {Array.isArray(v) ? v.join(", ") : String(v)}
        </Pill>
      ))}
    </div>
  );
}
