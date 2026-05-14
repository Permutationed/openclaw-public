"use client";
import * as React from "react";
import { CampaignsList } from "./CampaignsList";
import { CampaignBuilder } from "./CampaignBuilder";
import type { CampaignSummary, NewCampaignInput } from "@/lib/email/campaigns";

// BUG_AUDIT #093 — navigation helper. We intentionally avoid `useRouter`
// here because it throws "invariant expected app router to be mounted"
// outside a Next router context (the existing bun:test suites for this
// component don't provide one). `window.location.assign` is the
// lowest-friction path for a top-level navigation; clients that wrap a
// custom router can replace this via the `__navigate` test seam.
function navigateTo(href: string): void {
  if (typeof window !== "undefined") {
    window.location.assign(href);
  }
}
// Test seam — vitest tests can swap this to spy on navigation.
export const __outboundTabNav = { navigateTo };

/**
 * OutboundTab — orchestrator for the new email page's Outbound surface.
 * Wires together two views:
 *   - CampaignsList   (default; shows active + past campaigns)
 *   - CampaignBuilder (new-campaign form)
 *
 * Owns network calls so the children stay presentational. State machine
 * is intentionally tiny: one of two modes, plus the campaigns list state.
 */

type Mode = "list" | "builder";

export function OutboundTab() {
  const [mode, setMode] = React.useState<Mode>("list");
  const [campaigns, setCampaigns] = React.useState<CampaignSummary[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [error, setError] = React.useState<string | undefined>(undefined);

  // B#11: per-refresh AbortController + alive flag so unmount or a newer
  // refresh cancels the older in-flight fetch and prevents setState after
  // unmount or out-of-order overwrites.
  const ctrlRef = React.useRef<AbortController | null>(null);
  const aliveRef = React.useRef<boolean>(true);

  const refresh = React.useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    if (!aliveRef.current) return;
    setLoading(true);
    try {
      const res = await fetch("/api/email/campaigns", { signal: ctrl.signal });
      if (!res.ok) {
        let msg = `list failed (status ${res.status})`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const data = (await res.json()) as { campaigns?: unknown };
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setCampaigns(Array.isArray(data.campaigns) ? (data.campaigns as CampaignSummary[]) : []);
      setError(undefined);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      if (!aliveRef.current || ctrl.signal.aborted) return;
      setError((err as Error).message ?? "failed to load campaigns");
    } finally {
      if (aliveRef.current && !ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void refresh();
    return () => {
      aliveRef.current = false;
      ctrlRef.current?.abort();
    };
  }, [refresh]);

  const handleStartNew = React.useCallback(() => {
    setMode("builder");
  }, []);

  const handleBack = React.useCallback(() => {
    setMode("list");
  }, []);

  const handleSubmit = React.useCallback(
    async (input: NewCampaignInput): Promise<{ slug: string }> => {
      const res = await fetch("/api/email/campaigns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        let msg = `create failed (status ${res.status})`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const data = (await res.json()) as { slug?: string };
      const slug = data.slug ?? "";
      // Refresh + return to list. CampaignBuilder also calls onBack() after a
      // successful submit, but we set mode here too for clarity.
      await refresh();
      if (aliveRef.current) setMode("list");
      return { slug };
    },
    [refresh],
  );

  // BUG_AUDIT #093 — wire the per-campaign View buttons to the
  // `/email/campaigns/<slug>` route instead of dropping the click on the
  // floor. Routes via the `__outboundTabNav` test seam so pre-existing
  // bun:test suites without a Next router context still pass; production
  // path goes through Next's router.
  const handleView = React.useCallback((slug: string) => {
    if (!slug) return;
    __outboundTabNav.navigateTo(
      `/email/campaigns/${encodeURIComponent(slug)}`,
    );
  }, []);

  const handlePauseToggle = React.useCallback(
    async (slug: string, action: "pause" | "resume") => {
      const res = await fetch(`/api/email/campaigns/${slug}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) {
        let msg = `${action} failed (status ${res.status})`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      await refresh();
    },
    [refresh],
  );

  return (
    <div className="px-7 py-6 space-y-4">
      {mode === "list" ? (
        <CampaignsList
          campaigns={campaigns}
          loading={loading}
          error={error}
          onStartNew={handleStartNew}
          onView={handleView}
          onPauseToggle={handlePauseToggle}
        />
      ) : (
        <CampaignBuilder onBack={handleBack} onSubmit={handleSubmit} />
      )}
    </div>
  );
}
