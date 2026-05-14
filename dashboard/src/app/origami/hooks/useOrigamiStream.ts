"use client";

import * as React from "react";
import type { Company, CostEvent, OrigamiEvent, Person, Shard } from "@/lib/origami/types";

export interface StreamState {
  status: "idle" | "running" | "done" | "error";
  runId: string | null;
  shards: Shard[];
  companies: Company[];
  people: Person[];
  costEvents: CostEvent[];
  totalCostUsd: number;
  errors: string[];
  durationMs: number | null;
  verifiedCount: number;
  quarantinedCount: number;
}

const initial: StreamState = {
  status: "idle",
  runId: null,
  shards: [],
  companies: [],
  people: [],
  costEvents: [],
  totalCostUsd: 0,
  errors: [],
  durationMs: null,
  verifiedCount: 0,
  quarantinedCount: 0,
};

export function useOrigamiStream() {
  const [state, setState] = React.useState<StreamState>(initial);
  const ctlRef = React.useRef<AbortController | null>(null);

  // A2.12: Abort fetch on unmount so the SSE connection is torn down.
  React.useEffect(() => () => { ctlRef.current?.abort(); }, []);

  const start = React.useCallback(async (req: { prompt: string; targetCount: number; shardCount: number }) => {
    ctlRef.current?.abort();
    const ctl = new AbortController();
    ctlRef.current = ctl;
    setState({ ...initial, status: "running" });

    try {
      const res = await fetch("/api/origami/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: ctl.signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        setState((s) => ({ ...s, status: "error", errors: [`POST /api/origami/run → ${res.status}: ${txt.slice(0, 240)}`] }));
        return;
      }
      if (!res.body) {
        setState((s) => ({ ...s, status: "error", errors: ["no response body"] }));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let gotDone = false;
      const processFrame = (frame: string): void => {
        const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) return;
        try {
          const evt = JSON.parse(dataLine.slice(6)) as OrigamiEvent;
          if (evt.type === "done") gotDone = true;
          setState((s) => reduceEvent(s, evt));
        } catch {
          /* ignore malformed frame */
        }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        // M1: Normalize CRLF → LF so frames split correctly regardless of
        // server line endings.
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        // SSE frames are separated by blank lines.
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          processFrame(frame);
        }
      }
      // M1: After the reader closes, if the buffer holds a final SSE-looking
      // frame (no trailing blank line), process it before deciding the stream
      // ended without `done`.
      const tail = buf.replace(/\r\n/g, "\n").trim();
      if (tail.length > 0 && (tail.startsWith("data:") || tail.startsWith("event:"))) {
        processFrame(tail);
      }
      // A2.11: Stream ended without a "done" event — treat as error.
      if (!gotDone) {
        setState((s) => s.status === "running" ? { ...s, status: "error", errors: [...s.errors, "stream ended without done event"] } : s);
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setState((s) => ({ ...s, status: "error", errors: [...s.errors, String((err as Error).message ?? err)] }));
    }
  }, []);

  const cancel = React.useCallback(() => {
    ctlRef.current?.abort();
    setState((s) => ({ ...s, status: s.status === "running" ? "error" : s.status }));
  }, []);

  return { state, start, cancel };
}

export function reduceEvent(s: StreamState, e: OrigamiEvent): StreamState {
  switch (e.type) {
    case "plan":
      return { ...s, runId: e.runId };
    case "shard_started":
      return {
        ...s,
        shards: upsert(s.shards, { id: e.shardId, runId: e.runId, idx: e.idx, lens: e.lens, status: "running", companiesReturned: 0, durationMs: null, createdAt: Date.now() }, (x) => x.id),
      };
    case "shard_done":
      return {
        ...s,
        shards: s.shards.map((x) => x.id === e.shardId ? { ...x, status: "done", companiesReturned: e.companiesReturned, durationMs: e.durationMs } : x),
      };
    case "company_found":
      return { ...s, companies: upsert(s.companies, e.company, (c) => c.id) };
    case "person_found": {
      const next = upsert(s.people, e.person, (p) => p.id);
      return recomputeCounts({ ...s, people: next });
    }
    case "person_email_found":
      return {
        ...s,
        people: s.people.map((p) => p.id === e.personId ? {
          ...p,
          email: e.email,
          emailCandidate: e.emailCandidate ?? p.emailCandidate,
          emailStatus: e.emailStatus ?? p.emailStatus,
          emailConfidence: e.emailConfidence ?? p.emailConfidence,
          emailSourcesJson: e.emailSources ? JSON.stringify(e.emailSources) : p.emailSourcesJson,
          emailReason: e.emailReason ?? p.emailReason,
          emailEvidenceJson: e.emailEvidence ? JSON.stringify(e.emailEvidence) : p.emailEvidenceJson,
          emailProviderVotesJson: e.emailProviderVotes ? JSON.stringify(e.emailProviderVotes) : p.emailProviderVotesJson,
          emailVerificationProvider: e.emailVerificationProvider ?? p.emailVerificationProvider,
        } : p),
      };
    case "person_cross_verified":
      return recomputeCounts({
        ...s,
        people: s.people.map((p) => p.id === e.personId ? { ...p, crossVerifyOutcome: e.outcome, crossVerified: e.outcome === "match", linkedinUrl: e.verifiedUrl ?? p.linkedinUrl } : p),
      });
    case "person_audited":
      return recomputeCounts({
        ...s,
        people: s.people.map((p) => p.id === e.personId ? {
          ...p,
          auditTrust: e.verdict.trust,
          auditVerdict: e.verdict.verdict,
          auditRedFlagsJson: JSON.stringify(e.verdict.redFlags),
          verified: e.verified,
        } : p),
      });
    case "person_scored":
      return {
        ...s,
        people: s.people.map((p) => p.id === e.personId ? { ...p, fitScore: e.fitScore, fitReason: e.fitReason } : p),
      };
    case "cost_update":
      return {
        ...s,
        totalCostUsd: e.totalCostUsd,
        costEvents: [...s.costEvents, e.lastEvent],
      };
    case "done":
      return {
        ...s,
        status: "done",
        durationMs: e.durationMs,
        verifiedCount: e.verifiedCount,
        quarantinedCount: e.quarantinedCount,
        totalCostUsd: e.totalCostUsd,
      };
    case "error":
      // A2.11: On error events, set status: "error" so the client stops.
      return { ...s, status: "error", errors: [...s.errors, e.message] };
    default:
      return s;
  }
}

function recomputeCounts(s: StreamState): StreamState {
  let v = 0, q = 0;
  for (const p of s.people) {
    if (p.verified) v++;
    else q++;
  }
  return { ...s, verifiedCount: v, quarantinedCount: q };
}

function upsert<T>(arr: T[], next: T, keyFn: (x: T) => string): T[] {
  const key = keyFn(next);
  const idx = arr.findIndex((x) => keyFn(x) === key);
  if (idx === -1) return [...arr, next];
  const out = arr.slice();
  out[idx] = next;
  return out;
}
