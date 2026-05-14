"use client";
import * as React from "react";
import {
  DEFAULT_RULES,
  type AutoWithdrawRules,
  type SweepFrequencyHours,
} from "@/lib/linkedin-bot/auto-withdraw-rules.types";
import { useEscapeKey } from "@/hooks/useEscapeKey";

interface Props {
  open: boolean;
  onClose: () => void;
  /** Initial rules to render — usually fetched by the parent. Defaults to DEFAULT_RULES. */
  initial?: AutoWithdrawRules;
  /** Override the API URL (test seam). */
  apiUrl?: string;
  /** Notify caller after a successful save so it can re-pull. */
  onSaved?: (rules: AutoWithdrawRules) => void;
}

const FREQUENCY_OPTIONS: SweepFrequencyHours[] = [6, 12, 24];
const DEFAULT_API = "/api/linkedin/auto-withdraw-rules";

export function AutoWithdrawDrawer({
  open,
  onClose,
  initial,
  apiUrl = DEFAULT_API,
  onSaved,
}: Props) {
  const [rules, setRules] = React.useState<AutoWithdrawRules>(
    initial ?? DEFAULT_RULES,
  );
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [loaded, setLoaded] = React.useState(Boolean(initial));

  // BUG_AUDIT #095 — focus management. Snapshot previously-focused element
  // on open, focus the first interactive control, restore prior focus on
  // close. Sentinel spans (above and below the drawer body) wrap Tab.
  const drawerBodyRef = React.useRef<HTMLDivElement | null>(null);
  const prevFocusRef = React.useRef<Element | null>(null);
  React.useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      typeof document !== "undefined" ? document.activeElement : null;
    const id = window.setTimeout(() => {
      focusFirstInDrawer(drawerBodyRef.current);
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

  // BUG_AUDIT #061: Escape closes the drawer. The modal already manages
  // focus and Tab cycling; without an Escape listener keyboard users have
  // no dismiss path other than Tab-to-Close-button.
  useEscapeKey(onClose, { active: open });

  // Pull current rules each time the drawer opens so the form reflects any
  // remote edits since the last open.
  React.useEffect(() => {
    if (!open || initial) return;
    let cancelled = false;
    // BUG_AUDIT #062 — clear any prior error BEFORE the new fetch so the
    // user doesn't see the stale failure banner while the retry is in
    // flight. Re-applied on success too in case the failure path raced.
    setError(null);
    void (async () => {
      try {
        const r = await fetch(apiUrl, { cache: "no-store" });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as { rules?: AutoWithdrawRules };
        if (!cancelled && j.rules) {
          setRules(j.rules);
          setLoaded(true);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, initial, apiUrl]);

  if (!open) return null;

  function update<K extends keyof AutoWithdrawRules>(
    key: K,
    value: AutoWithdrawRules[K],
  ) {
    setRules((prev) => ({ ...prev, [key]: value }));
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const { updatedAt: _ignored, ...payload } = rules;
      void _ignored;
      const r = await fetch(apiUrl, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = (await r.json()) as {
        rules?: AutoWithdrawRules;
        error?: string;
      };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      if (j.rules) {
        setRules(j.rules);
        onSaved?.(j.rules);
      }
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    // BUG_AUDIT #095 — full focus management: explicit `aria-modal="true"`
    // so screen readers treat this as a modal, plus focus sentinels that
    // wrap Tab/Shift-Tab and an initial focus + restore-on-close effect
    // (handled outside the JSX to avoid duplicating the trap logic).
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Auto-withdraw rules"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <span
        tabIndex={0}
        aria-hidden="true"
        data-focus-sentinel="top"
        onFocus={() => focusLastInDrawer(drawerBodyRef.current)}
      />
      <div ref={drawerBodyRef} tabIndex={-1} className="w-full max-w-md border-2 border-ink bg-surface shadow-brut">
        <header className="px-4 py-3 border-b-2 border-ink flex items-center justify-between">
          <h3 className="font-mono text-sm font-bold uppercase tracking-wider text-ink">
            Auto-withdraw rules
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="font-mono text-xs text-ink-mute hover:text-ink"
          >
            ✕
          </button>
        </header>
        <div className="p-4 space-y-4">
          {!loaded && !error && (
            <div className="font-mono text-xs text-ink-mute">Loading…</div>
          )}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={rules.enabled}
              onChange={(e) => update("enabled", e.target.checked)}
              className="border-2 border-ink"
            />
            <span className="font-mono text-xs uppercase tracking-wider text-ink">
              Enable scheduled auto-withdraw
            </span>
          </label>

          <label className="block">
            <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
              Pending threshold (days)
            </span>
            <input
              type="number"
              min={1}
              max={365}
              value={rules.pendingDaysThreshold}
              onChange={(e) =>
                update("pendingDaysThreshold", Number(e.target.value))
              }
              className="mt-1 w-full h-8 px-2 border-2 border-ink bg-surface font-mono text-xs"
            />
          </label>

          <label className="block opacity-60">
            <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
              Require no profile activity for (days) ·{" "}
              <span className="text-warn font-bold">not enforced yet</span>
            </span>
            <input
              type="number"
              min={0}
              max={365}
              value={rules.requireNoProfileActivityDays}
              onChange={(e) =>
                update(
                  "requireNoProfileActivityDays",
                  Number(e.target.value),
                )
              }
              className="mt-1 w-full h-8 px-2 border-2 border-ink bg-surface font-mono text-xs"
            />
            {/* BUG-A-27 (medium): visibly mark this field as not-yet-enforced
                so the operator doesn't trust a setting the sweep ignores. The
                value is still validated + persisted (forward compat) but the
                sweep currently consults only enabled + pendingDaysThreshold. */}
          </label>

          <label className="flex items-center gap-2 opacity-60">
            <input
              type="checkbox"
              checked={rules.requireNoProfileViewedYou}
              onChange={(e) =>
                update("requireNoProfileViewedYou", e.target.checked)
              }
              className="border-2 border-ink"
            />
            <span className="font-mono text-xs text-ink">
              Skip if they viewed your profile recently ·{" "}
              <span className="text-warn font-bold">not enforced yet</span>
            </span>
          </label>

          <label className="block">
            <span className="font-mono text-[10px] uppercase tracking-wider text-ink-mute">
              Sweep cadence
            </span>
            <select
              value={rules.sweepFrequencyHours}
              onChange={(e) =>
                update(
                  "sweepFrequencyHours",
                  Number(e.target.value) as SweepFrequencyHours,
                )
              }
              className="mt-1 w-full h-8 px-2 border-2 border-ink bg-surface font-mono text-xs"
            >
              {FREQUENCY_OPTIONS.map((h) => (
                <option key={h} value={h}>
                  every {h}h
                </option>
              ))}
            </select>
          </label>

          {error && (
            <div className="border-2 border-err bg-err text-white font-mono text-xs p-2">
              {error}
            </div>
          )}
        </div>
        <footer className="px-4 py-3 border-t-2 border-ink flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-3 py-1 border-2 border-ink bg-surface text-ink font-mono text-xs font-bold uppercase tracking-wider hover:bg-ink hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            // BUG-A-39 (high): the previous code allowed Save even when the
            // initial GET had failed (loaded=false, error set). The form
            // showed DEFAULT_RULES (enabled=false) and Save would PUT those,
            // silently disabling auto-withdraw on a network blip. Disable
            // Save until either the initial GET succeeded OR the parent
            // supplied an `initial` value, so a failed-load can't overwrite
            // server state with defaults.
            disabled={saving || (!loaded && !initial)}
            data-action="save-rules"
            title={
              !loaded && !initial
                ? "rules haven't loaded yet — refresh to retry, then change settings"
                : undefined
            }
            className="px-3 py-1 border-2 border-ink bg-accent text-white font-mono text-xs font-bold uppercase tracking-wider disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save rules"}
          </button>
        </footer>
      </div>
      <span
        tabIndex={0}
        aria-hidden="true"
        data-focus-sentinel="bottom"
        onFocus={() => focusFirstInDrawer(drawerBodyRef.current)}
      />
    </div>
  );
}

// BUG_AUDIT #095 — focus-trap helpers used by the sentinels above.
function getFocusables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}
function focusFirstInDrawer(root: HTMLElement | null) {
  const f = getFocusables(root);
  f[0]?.focus();
}
function focusLastInDrawer(root: HTMLElement | null) {
  const f = getFocusables(root);
  f[f.length - 1]?.focus();
}
