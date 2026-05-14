"use client";

import * as React from "react";
import { Card, CardContent, CardHeader, CardTitle, Button } from "@/components/ui/primitives";
import { Pill } from "@/components/ui/Pill";
import { fmtRelative } from "@/lib/utils";
import { useAbortablePoll } from "@/hooks/useAbortablePoll";

interface AcceptanceState {
  counts: { pending: number; accepted: number; unknown: number; withdrawn: number };
  pendingDigestSize: number;
  lastPollAt: string | null;
  lastDigestAt: string | null;
}

interface RepliesState {
  totalThreads: number;
  withCampaign: number;
  alerted: number;
  lastPollAt: string | null;
}

export function LinkedInPollersPanel() {
  const [acceptance, setAcceptance] = React.useState<AcceptanceState | null>(null);
  const [replies, setReplies] = React.useState<RepliesState | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string>("");

  const { refresh } = useAbortablePoll<{
    a: AcceptanceState | null;
    r: RepliesState | null;
    aErr?: string;
    rErr?: string;
  }>({
    fetcher: async (signal) => {
      const [aRes, rRes] = await Promise.all([
        fetch("/api/linkedin/acceptance", { cache: "no-store", signal }),
        fetch("/api/linkedin/replies", { cache: "no-store", signal }),
      ]);
      const aJson = await aRes.json().catch(() => null);
      const rJson = await rRes.json().catch(() => null);

      // Deeply validate `counts` is an object with numeric pending/accepted
      // so a malformed `{ error: "..." }` response doesn't crash render on
      // `.pending`.
      let a: AcceptanceState | null = null;
      let aErr: string | undefined;
      if (
        aRes.ok &&
        aJson &&
        typeof aJson === "object" &&
        aJson.counts &&
        typeof aJson.counts === "object" &&
        typeof aJson.counts.pending === "number" &&
        typeof aJson.counts.accepted === "number"
      ) {
        a = aJson as AcceptanceState;
      } else if (!aRes.ok) {
        aErr = `acceptance: ${aJson?.error ?? `HTTP ${aRes.status}`}`;
      } else {
        aErr = "acceptance: unexpected response shape";
      }

      let r: RepliesState | null = null;
      let rErr: string | undefined;
      if (rRes.ok && rJson && typeof rJson === "object") {
        r = rJson as RepliesState;
      } else if (!rRes.ok) {
        rErr = `replies: ${rJson?.error ?? `HTTP ${rRes.status}`}`;
      }
      return { a, r, aErr, rErr };
    },
    intervalMs: 30_000,
    onSuccess: ({ a, r, aErr, rErr }) => {
      if (a) setAcceptance(a);
      if (r) setReplies(r);
      if (aErr) setNote(aErr);
      else if (rErr) setNote(rErr);
    },
    onError: (err) => setNote(`refresh failed: ${err.message}`),
  });

  const trigger = async (path: string, body: unknown, label: string) => {
    setBusy(label);
    setNote("");
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = (await res.json()) as { ok?: boolean; result?: unknown; error?: string };
      if (!res.ok || j.ok === false) {
        setNote(`${label}: ${j.error ?? `HTTP ${res.status}`}`);
      } else {
        setNote(`${label}: ${describeResult(j.result)}`);
        await refresh();
      }
    } catch (err) {
      setNote(`${label}: ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Acceptance poller</CardTitle>
          <Pill variant={acceptance && acceptance.lastPollAt ? "ok" : "default"}>
            {acceptance?.lastPollAt ? fmtRelative(acceptance.lastPollAt) : "never polled"}
          </Pill>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {acceptance ? (
            <ul className="text-zinc-400 space-y-1">
              <li>Pending invites tracked: <span className="text-zinc-100">{acceptance.counts.pending}</span></li>
              <li>Accepted (lifetime): <span className="text-zinc-100">{acceptance.counts.accepted}</span></li>
              <li>Queued for digest: <span className="text-zinc-100">{acceptance.pendingDigestSize}</span></li>
              <li>Last digest: <span className="text-zinc-100">{acceptance.lastDigestAt ? fmtRelative(acceptance.lastDigestAt) : "never"}</span></li>
            </ul>
          ) : (
            <p className="text-zinc-500">loading…</p>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="default"
              disabled={!!busy}
              onClick={() => trigger("/api/linkedin/acceptance", { action: "poll" }, "poll")}
            >
              {busy === "poll" ? "polling…" : "Poll now"}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={!!busy || acceptance?.pendingDigestSize === 0}
              onClick={() => trigger("/api/linkedin/acceptance", { action: "digest" }, "digest")}
            >
              {busy === "digest" ? "sending…" : "Send digest"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Reply poller</CardTitle>
          <Pill variant={replies && replies.lastPollAt ? "ok" : "default"}>
            {replies?.lastPollAt ? fmtRelative(replies.lastPollAt) : "never polled"}
          </Pill>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {replies ? (
            <ul className="text-zinc-400 space-y-1">
              <li>Threads tracked: <span className="text-zinc-100">{replies.totalThreads}</span></li>
              <li>Matched to a campaign: <span className="text-zinc-100">{replies.withCampaign}</span></li>
              <li>Alerted on Telegram: <span className="text-zinc-100">{replies.alerted}</span></li>
            </ul>
          ) : (
            <p className="text-zinc-500">loading…</p>
          )}
          <Button
            size="sm"
            disabled={!!busy}
            onClick={() => trigger("/api/linkedin/replies", {}, "replies")}
          >
            {busy === "replies" ? "sweeping…" : "Sweep inbox now"}
          </Button>
        </CardContent>
      </Card>

      {note && (
        <div className="md:col-span-2 text-xs text-zinc-500">
          {note}
        </div>
      )}
    </div>
  );
}

function describeResult(r: unknown): string {
  if (!r || typeof r !== "object") return "ok";
  const o = r as Record<string, unknown>;
  if (typeof o.note === "string") return String(o.note);
  if (typeof o.delivered === "boolean") return `delivered=${o.delivered}, count=${o.count ?? 0}`;
  return "ok";
}
