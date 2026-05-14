"use client";
import * as React from "react";
import {
  Button,
  Input,
  Textarea,
  Separator,
  ScrollArea,
} from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { cn, fmtRelative } from "@/lib/utils";

export type ActionType = "claude" | "codex" | "cron" | "outbound";

export interface ActionRunModalProps {
  open: boolean;
  onClose: () => void;
  actionType: ActionType;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onSubmit?: (payload: any) => void;
}

interface CronEntry {
  id: string;
  schedule: string;
  command: string;
}

export function ActionRunModal({
  open,
  onClose,
  actionType,
  onSubmit,
}: ActionRunModalProps) {
  // E1-15: ESC to close — but skip if a child handler already consumed it
  // (e.g. an inline combobox dismissing its dropdown).
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // E1-10: overlay click should only close when the user actually clicked
  // on the overlay — track mousedown target so a drag-select inside the
  // dialog that releases on the overlay does NOT close.
  const mouseDownOnOverlayRef = React.useRef(false);

  // BUG_AUDIT #094 — initial focus, sentinel-based wrap, and focus restore.
  // The dialog already had role="dialog" + aria-modal but no actual focus
  // trap, so Tab leaked into the page underneath. We:
  //  1. snapshot the previously-focused element on open and restore on close
  //  2. focus the dialog body on open (or the first tabbable element)
  //  3. surround the dialog with focus sentinels that wrap Tab/Shift-Tab
  const dialogRef = React.useRef<HTMLDivElement | null>(null);
  const prevFocusRef = React.useRef<Element | null>(null);
  React.useEffect(() => {
    if (!open) return;
    prevFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
    // Defer to next frame so the freshly mounted form children exist.
    const id = window.setTimeout(() => {
      const root = dialogRef.current;
      if (!root) return;
      const focusables = root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = focusables[0];
      if (first) first.focus();
      else root.focus();
    }, 0);
    return () => {
      window.clearTimeout(id);
      const prev = prevFocusRef.current;
      if (prev && prev instanceof HTMLElement) {
        try {
          prev.focus();
        } catch {
          /* ignore */
        }
      }
    };
  }, [open]);

  function focusFirst() {
    const root = dialogRef.current;
    if (!root) return;
    const focusables = root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    focusables[0]?.focus();
  }
  function focusLast() {
    const root = dialogRef.current;
    if (!root) return;
    const focusables = root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    focusables[focusables.length - 1]?.focus();
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onMouseDown={(e) => {
        mouseDownOnOverlayRef.current = e.target === e.currentTarget;
      }}
      onMouseUp={(e) => {
        if (
          mouseDownOnOverlayRef.current &&
          e.target === e.currentTarget
        ) {
          onClose();
        }
        mouseDownOnOverlayRef.current = false;
      }}
      role="presentation"
    >
      {/* Top focus sentinel — receiving focus here means Shift-Tab from the
          first dialog control wrapped past the start; jump to the last. */}
      <span
        tabIndex={0}
        aria-hidden="true"
        data-focus-sentinel="top"
        onFocus={focusLast}
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="relative mx-4 w-full max-w-2xl border-2 border-ink bg-surface shadow-brut"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onMouseUp={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="action-modal-title"
      >
        <div className="flex items-center justify-between border-b-2 border-ink px-5 py-3">
          <div className="flex items-center gap-2">
            <Pill variant="default">{actionType}</Pill>
            <h3 id="action-modal-title" className="text-sm font-semibold text-ink">
              {titleFor(actionType)}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="border-2 border-transparent p-1 font-mono text-ink-mute hover:border-ink hover:text-ink"
            aria-label="Close"
          >
            ×
          </button>
        </div>
        <div className="p-5">
          {actionType === "claude" && (
            <ClaudeForm onSubmit={onSubmit} />
          )}
          {actionType === "codex" && (
            <CodexForm onSubmit={onSubmit} />
          )}
          {actionType === "cron" && <CronForm onSubmit={onSubmit} />}
          {actionType === "outbound" && (
            <OutboundForm onSubmit={onSubmit} onClose={onClose} />
          )}
        </div>
      </div>
      {/* Bottom focus sentinel — wraps Tab past the last control to the
          first one inside the dialog. */}
      <span
        tabIndex={0}
        aria-hidden="true"
        data-focus-sentinel="bottom"
        onFocus={focusFirst}
      />
    </div>
  );
}

function titleFor(t: ActionType): string {
  switch (t) {
    case "claude":
      return "Run Claude Code";
    case "codex":
      return "Drive Codex.app";
    case "cron":
      return "Manage Cron";
    case "outbound":
      return "New Outbound Campaign";
  }
}

function recordRun(run: {
  type: ActionType;
  prompt: string;
  status: "running" | "ok" | "error";
}) {
  if (typeof window === "undefined") return;
  try {
    const key = "openclaw.recent-runs";
    const raw = window.localStorage.getItem(key);
    const list = raw ? (JSON.parse(raw) as unknown[]) : [];
    // Prefer crypto.randomUUID when available — collision-resistant and
    // avoids the birthday-bound that the old 8-char base36 random had.
    const newId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2, 10);
    const entry = {
      id: newId,
      type: run.type,
      prompt: run.prompt,
      startedAt: new Date().toISOString(),
      status: run.status,
    };
    list.unshift(entry);
    window.localStorage.setItem(key, JSON.stringify(list.slice(0, 20)));
  } catch {
    /* ignore */
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ClaudeForm({ onSubmit }: { onSubmit?: (p: any) => void }) {
  const [prompt, setPrompt] = React.useState("");
  const [cwd, setCwd] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [output, setOutput] = React.useState("");
  const abortRef = React.useRef<AbortController | null>(null);

  // L3: synchronous unmount guard so the SSE-stream loop and any pending
  // setState calls in the catch/finally don't fire on an unmounted form
  // when the modal closes mid-run.
  const aliveRef = React.useRef(true);

  // If the modal closes mid-run, abort the SSE stream so the server-side
  // claude subprocess isn't kept alive uselessly.
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const submit = async () => {
    if (!prompt.trim() || running) return;
    setRunning(true);
    setOutput("");
    recordRun({ type: "claude", prompt, status: "running" });
    onSubmit?.({ prompt, cwd: cwd || undefined });
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch("/api/actions/claude", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt,
          cwd: cwd || undefined,
          stream: true,
        }),
        signal: ctrl.signal,
      });
      if (!aliveRef.current) return;
      if (!res.body) {
        setOutput("(no response body)");
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!aliveRef.current) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const m = line.match(/^data: (.*)$/m);
          if (!m) continue;
          try {
            const ev = JSON.parse(m[1]) as { type: string; data: string };
            if (ev.type === "stdout" || ev.type === "stderr") {
              if (aliveRef.current) setOutput((o) => o + ev.data);
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch (err) {
      const isAbort = (err as { name?: string })?.name === "AbortError";
      if (!isAbort && aliveRef.current) {
        setOutput(String((err as Error)?.message ?? err));
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (aliveRef.current) setRunning(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="mb-1 block text-xs text-zinc-400">Prompt</label>
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Ask Claude Code to do something..."
          rows={6}
        />
      </div>
      <div>
        <label className="mb-1 block text-xs text-zinc-400">
          cwd (optional)
        </label>
        <Input
          value={cwd}
          onChange={(e) => setCwd(e.target.value)}
          placeholder="/Users/you/project"
        />
      </div>
      <div className="flex justify-end">
        <Button onClick={submit} disabled={running || !prompt.trim()}>
          {running ? "Running…" : "Run"}
        </Button>
      </div>
      {(output || running) && (
        <div>
          <Separator className="my-3" />
          <div className="mb-1 text-xs text-zinc-400">Output</div>
          <ScrollArea className="max-h-72 rounded-md border border-zinc-800 bg-black/40 p-3">
            <pre className="whitespace-pre-wrap text-xs text-zinc-200">
              {output || "(streaming…)"}
            </pre>
          </ScrollArea>
        </div>
      )}
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function CodexForm({ onSubmit }: { onSubmit?: (p: any) => void }) {
  const [prompt, setPrompt] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<{
    screenshot?: string;
    durationMs?: number;
    steps?: Array<{ step: string; ok: boolean; ms: number }>;
    error?: string;
  } | null>(null);
  const codexAbortRef = React.useRef<AbortController | null>(null);
  // AbortController cancels the network request but NOT res.json() body
  // parsing. If the modal unmounts while the body is being parsed, the
  // promise still resolves and would call setState on a dead component.
  // `aliveRef` is a synchronous unmount guard for those late callbacks.
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      codexAbortRef.current?.abort();
    };
  }, []);

  const submit = async () => {
    if (!prompt.trim() || running) return;
    setRunning(true);
    setResult(null);
    recordRun({ type: "codex", prompt, status: "running" });
    onSubmit?.({ prompt });
    codexAbortRef.current?.abort();
    const ctrl = new AbortController();
    codexAbortRef.current = ctrl;
    try {
      const res = await fetch("/api/actions/codex", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal: ctrl.signal,
      });
      const data = await res.json();
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setResult(data);
    } catch (err) {
      const isAbort = (err as { name?: string })?.name === "AbortError";
      if (!isAbort && aliveRef.current) {
        setResult({ error: String((err as Error)?.message ?? err) });
      }
    } finally {
      if (codexAbortRef.current === ctrl) codexAbortRef.current = null;
      if (aliveRef.current) setRunning(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="mb-1 block text-xs text-zinc-400">Prompt</label>
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Tell Codex.app what to build..."
          rows={6}
        />
      </div>
      <div className="flex justify-end">
        <Button onClick={submit} disabled={running || !prompt.trim()}>
          {running ? "Driving…" : "Drive Codex"}
        </Button>
      </div>
      {result && (
        <div>
          <Separator className="my-3" />
          <div className="mb-1 text-xs text-zinc-400">Result</div>
          <pre className="whitespace-pre-wrap rounded-md border border-zinc-800 bg-black/40 p-3 text-xs text-zinc-200">
            {JSON.stringify(result, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function CronForm({ onSubmit }: { onSubmit?: (p: any) => void }) {
  const [crons, setCrons] = React.useState<CronEntry[]>([]);
  const [loadErr, setLoadErr] = React.useState<string | null>(null);
  const [addErr, setAddErr] = React.useState<string | null>(null);
  const [schedule, setSchedule] = React.useState("");
  const [command, setCommand] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  // E1-13: two-stage confirm for destructive remove.
  const [pendingRemoveId, setPendingRemoveId] = React.useState<string | null>(null);

  // E1-14: AbortController + alive ref to avoid setState on unmounted CronForm.
  const aliveRef = React.useRef(true);
  const refreshAbortRef = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      refreshAbortRef.current?.abort();
    };
  }, []);

  const refresh = React.useCallback(async () => {
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    try {
      const res = await fetch("/api/actions/cron", { signal: ctrl.signal });
      const data = await res.json();
      if (!aliveRef.current || ctrl.signal.aborted) return;
      if (Array.isArray(data?.crons)) {
        setCrons(data.crons as CronEntry[]);
        setLoadErr(null);
      } else if (data?.error) {
        setLoadErr(String(data.error));
      }
    } catch (err) {
      const isAbort = (err as { name?: string })?.name === "AbortError";
      if (!isAbort && aliveRef.current) {
        setLoadErr(String((err as Error)?.message ?? err));
      }
    } finally {
      if (refreshAbortRef.current === ctrl) refreshAbortRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const add = async () => {
    if (!schedule.trim() || !command.trim() || busy) return;
    setBusy(true);
    setAddErr(null);
    try {
      // E1-12: only clear inputs when the POST actually succeeded; surface
      // server error otherwise so the user doesn't lose their typing.
      const res = await fetch("/api/actions/cron", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ schedule, command }),
      });
      if (!res.ok) {
        let msg = `cron ${res.status}`;
        try {
          const data = await res.json();
          if (data?.error) msg = String(data.error);
        } catch {
          /* ignore */
        }
        if (aliveRef.current) setAddErr(msg);
        return;
      }
      onSubmit?.({ schedule, command });
      recordRun({
        type: "cron",
        prompt: `${schedule} ${command}`,
        status: "ok",
      });
      if (aliveRef.current) {
        setSchedule("");
        setCommand("");
      }
      await refresh();
    } catch (err) {
      if (aliveRef.current) {
        setAddErr(String((err as Error)?.message ?? err));
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const remove = async (id: string) => {
    // E1-13: require explicit confirmation — first click sets pending; second click within
    // the same row commits the delete.
    if (pendingRemoveId !== id) {
      setPendingRemoveId(id);
      return;
    }
    setBusy(true);
    try {
      await fetch(`/api/actions/cron?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (aliveRef.current) setPendingRemoveId(null);
      await refresh();
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <div className="mb-2 text-xs text-zinc-400">Existing crons</div>
        <div className="rounded-md border border-zinc-800 bg-black/30">
          {loadErr ? (
            <div className="p-3 text-xs text-red-400">{loadErr}</div>
          ) : crons.length === 0 ? (
            <div className="p-3 text-xs text-zinc-500">No crons.</div>
          ) : (
            <ul className="divide-y divide-zinc-800">
              {crons.map((c) => (
                <li
                  key={c.id}
                  className="flex items-center justify-between gap-3 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-xs text-zinc-300">
                      {c.schedule}
                    </div>
                    <div className="truncate text-xs text-zinc-500">
                      {c.command}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => remove(c.id)}
                    disabled={busy}
                  >
                    {pendingRemoveId === c.id ? "Confirm?" : "Remove"}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <Separator />
      <div className="space-y-2">
        <div>
          <label className="mb-1 block text-xs text-zinc-400">
            Schedule (cron expr)
          </label>
          <Input
            value={schedule}
            onChange={(e) => setSchedule(e.target.value)}
            placeholder="*/15 * * * *"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-zinc-400">Command</label>
          <Input
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="openclaw run something"
          />
        </div>
        <div className="flex justify-end">
          <Button
            onClick={add}
            disabled={busy || !schedule.trim() || !command.trim()}
          >
            Add
          </Button>
        </div>
        {addErr && <div className="text-xs text-red-400">{addErr}</div>}
      </div>
    </div>
  );
}

const VENDORS: Array<{ value: string; label: string; disabled: boolean }> = [
  { value: "none", label: "None (stub)", disabled: false },
];

function OutboundForm({
  onSubmit,
  onClose,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}: { onSubmit?: (p: any) => void; onClose: () => void }) {
  const [slug, setSlug] = React.useState("");
  const [template, setTemplate] = React.useState("");
  const [vendor, setVendor] = React.useState("none");
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{
    path?: string;
    error?: string;
  } | null>(null);

  // L3: alive guard + bounded fetch. The /api/actions/outbound POST has no
  // intrinsic timeout — without these, closing the modal while a slow
  // create-campaign request is in flight would later setState on an
  // unmounted form. AbortSignal.timeout(60_000) caps any single request so
  // an unresponsive server doesn't hang busy=true forever either.
  const aliveRef = React.useRef(true);
  const abortRef = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const submit = async () => {
    if (!slug.trim() || busy) return;
    setBusy(true);
    setResult(null);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    // 60s upper bound on any single submission. AbortSignal.timeout is
    // standard in modern runtimes; falls back gracefully via the manual
    // controller if unavailable.
    const timeoutId =
      typeof setTimeout !== "undefined"
        ? setTimeout(() => ctrl.abort(), 60_000)
        : null;
    try {
      const res = await fetch("/api/actions/outbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug, template, vendor }),
        signal: ctrl.signal,
      });
      const data = await res.json();
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setResult(data);
      if (res.ok) {
        recordRun({
          type: "outbound",
          prompt: slug,
          status: "ok",
        });
        onSubmit?.({ slug, template, vendor });
      }
    } catch (err) {
      const isAbort = (err as { name?: string })?.name === "AbortError";
      if (!isAbort && aliveRef.current) {
        setResult({ error: String((err as Error)?.message ?? err) });
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (abortRef.current === ctrl) abortRef.current = null;
      if (aliveRef.current) setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="mb-1 block text-xs text-zinc-400">
          Campaign slug
        </label>
        <Input
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          placeholder="q2-yc-founders"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs text-zinc-400">
          Message template
        </label>
        <Textarea
          value={template}
          onChange={(e) => setTemplate(e.target.value)}
          rows={6}
          placeholder="Hi {{name}}, ..."
        />
      </div>
      <div>
        <label className="mb-1 block text-xs text-zinc-400">Vendor</label>
        <select
          value={vendor}
          onChange={(e) => setVendor(e.target.value)}
          className={cn(
            "flex h-9 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1 text-sm text-zinc-100",
            "focus:outline-none focus:ring-2 focus:ring-emerald-500/40",
          )}
        >
          {VENDORS.map((v) => (
            <option key={v.value} value={v.value} disabled={v.disabled}>
              {v.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={submit} disabled={busy || !slug.trim()}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </div>
      {result && (
        <div className="rounded-md border border-zinc-800 bg-black/40 p-3 text-xs">
          {result.error ? (
            <span className="text-red-400">{result.error}</span>
          ) : (
            <span className="text-emerald-400">
              Created at {result.path}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// fmtRelative kept around for parent table consumers.
export { fmtRelative };
