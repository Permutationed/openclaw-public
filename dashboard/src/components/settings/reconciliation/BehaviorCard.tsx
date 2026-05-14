"use client";
import * as React from "react";
import { Card, CardHeader, CardTitle } from "@/components/ui/primitives";
import { Toggle } from "@/components/settings/Toggle";
import {
  fetchReconciliationSettings,
  saveReconciliationSettings,
  type ReconciliationResult,
  type ReconciliationSettings,
} from "@/lib/settings/reconciliation-client";

type BehaviorClient = {
  fetchSettings: () => Promise<ReconciliationResult<ReconciliationSettings>>;
  saveSettings: (
    next: ReconciliationSettings,
  ) => Promise<ReconciliationResult<ReconciliationSettings>>;
};

const DEFAULT_CLIENT: BehaviorClient = {
  fetchSettings: fetchReconciliationSettings,
  saveSettings: saveReconciliationSettings,
};

type ToggleKey = keyof ReconciliationSettings["toggles"];

const TOGGLE_DEFS: Array<{ key: ToggleKey; label: string }> = [
  { key: "autoRescanOnNewEmail", label: "Auto-rescan on new email" },
  { key: "suggestReplyTimesFromCalendar", label: "Suggest reply times from Calendar" },
  { key: "crossCheckEmailVsHyper", label: "Cross-check email vs Hyper" },
  { key: "crossCheckGranolaVsHyper", label: "Cross-check Granola vs Hyper" },
  { key: "autoAnswerHyperQuestions", label: "Auto-answer Hyper questions (Qwen)" },
  { key: "updateHyperFromEmailFacts", label: "Update Hyper from email facts" },
  { key: "updateHyperFromGranolaTranscripts", label: "Update Hyper from Granola transcripts" },
];

const THRESHOLD_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0.75, label: "≥ 0.75" },
  { value: 0.85, label: "≥ 0.85 (recommended)" },
  { value: 0.95, label: "≥ 0.95 (strict)" },
  { value: 1, label: "Manual review" },
];

const THRESHOLD_VALUES = THRESHOLD_OPTIONS.map((o) => o.value);

/** Snap an arbitrary number to the nearest supported threshold option. */
function normalizeThreshold(n: number): number {
  if (!Number.isFinite(n)) return 0.85;
  let best = THRESHOLD_VALUES[0];
  let bestDiff = Math.abs(n - best);
  for (const v of THRESHOLD_VALUES.slice(1)) {
    const d = Math.abs(n - v);
    if (d < bestDiff) {
      best = v;
      bestDiff = d;
    }
  }
  return best;
}

/** Normalize unknown thrown values to a human-readable string. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    try {
      return JSON.stringify(err);
    } catch {
      return Object.prototype.toString.call(err);
    }
  }
  return String(err);
}

export interface BehaviorCardProps {
  client?: BehaviorClient;
  /** Surface a load/save failure to the parent. */
  onError?: (msg: string) => void;
  /** Called whenever settings successfully load or save (panel mirrors threshold). */
  onSettingsChange?: (next: ReconciliationSettings) => void;
}

export function BehaviorCard({
  client = DEFAULT_CLIENT,
  onError,
  onSettingsChange,
}: BehaviorCardProps) {
  const [settings, setSettings] = React.useState<ReconciliationSettings | null>(null);
  /** Single in-flight save flag — prevents stale concurrent saves entirely. */
  const [busy, setBusy] = React.useState<boolean>(false);
  /** Last server-confirmed settings, used to revert optimistic state on save failure. */
  const refLastGood = React.useRef<ReconciliationSettings | null>(null);
  /** Monotonic gen — only the latest save's success can update settings/lastGood. */
  const refSaveGen = React.useRef(0);
  /** Stable callbacks via refs so commit() doesn't re-fire effects. */
  const refOnError = React.useRef(onError);
  refOnError.current = onError;
  const refOnSettingsChange = React.useRef(onSettingsChange);
  refOnSettingsChange.current = onSettingsChange;

  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await client.fetchSettings();
        if (!alive) return;
        // Normalize threshold incoming so the dropdown always matches an option.
        const normalized: ReconciliationSettings = {
          ...r.data,
          autoCorrectConfidenceThreshold: normalizeThreshold(
            r.data.autoCorrectConfidenceThreshold,
          ),
        };
        setSettings(normalized);
        refLastGood.current = normalized;
        refOnSettingsChange.current?.(normalized);
        if (r.source === "stub-fallback" && r.error) {
          refOnError.current?.(`Could not load settings (degraded): ${r.error}`);
        }
      } catch (err) {
        if (!alive) return;
        refOnError.current?.(`Could not load settings: ${describeError(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, [client]);

  async function commit(next: ReconciliationSettings) {
    if (busy) return; // Pessimistic gate — the UI also disables controls
    const myGen = ++refSaveGen.current;
    const previous = refLastGood.current ?? settings;
    setSettings(next);
    setBusy(true);
    try {
      const r = await client.saveSettings(next);
      if (myGen !== refSaveGen.current) return; // stale (shouldn't happen with busy gate, defensive)
      const normalized: ReconciliationSettings = {
        ...r.data,
        autoCorrectConfidenceThreshold: normalizeThreshold(
          r.data.autoCorrectConfidenceThreshold,
        ),
      };
      setSettings(normalized);
      refLastGood.current = normalized;
      refOnSettingsChange.current?.(normalized);
    } catch (err) {
      // Revert ONLY if I'm still the latest — a newer save would have already
      // reconciled, so don't clobber it.
      if (myGen === refSaveGen.current && previous) {
        setSettings(previous);
      }
      refOnError.current?.(`Save failed: ${describeError(err)}`);
    } finally {
      if (myGen === refSaveGen.current) setBusy(false);
    }
  }

  function onToggleChange(key: ToggleKey, nextValue: boolean) {
    if (!settings) return;
    void commit({
      ...settings,
      toggles: { ...settings.toggles, [key]: nextValue },
    });
  }

  function onThresholdChange(value: number) {
    if (!settings) return;
    const v = normalizeThreshold(value);
    void commit({
      ...settings,
      autoCorrectConfidenceThreshold: v,
    });
  }

  const controlsDisabled = !settings || busy;
  // Make sure the displayed select value always matches one of THRESHOLD_OPTIONS
  // so React doesn't render an "unknown selected option" state.
  const thresholdValue = settings
    ? normalizeThreshold(settings.autoCorrectConfidenceThreshold)
    : 0.85;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Behavior</CardTitle>
      </CardHeader>
      <div className="px-4 py-3" aria-busy={busy}>
        {TOGGLE_DEFS.map((def, i) => {
          const checked = settings?.toggles[def.key] ?? false;
          const isLast = i === TOGGLE_DEFS.length - 1;
          return (
            <div
              key={def.key}
              className={
                "flex items-center justify-between py-2" +
                (isLast ? "" : " border-b border-border-soft")
              }
            >
              <span className="text-sm text-ink">{def.label}</span>
              <Toggle
                checked={checked}
                onChange={(nv) => onToggleChange(def.key, nv)}
                ariaLabel={def.label}
                disabled={controlsDisabled}
              />
            </div>
          );
        })}
        <div className="mt-3 pt-3 border-t border-border-soft">
          <label className="block">
            <span className="block font-mono text-[10px] font-bold uppercase tracking-wider text-ink-mute mb-1">
              Auto-correct confidence threshold
            </span>
            <select
              data-confidence-threshold
              aria-label="Auto-correct confidence threshold"
              value={thresholdValue}
              onChange={(e) => onThresholdChange(Number(e.target.value))}
              disabled={controlsDisabled}
              className="w-full bg-surface border-2 border-ink px-3 py-2 text-sm text-ink outline-none disabled:opacity-50"
            >
              {THRESHOLD_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    </Card>
  );
}
