import { join, dirname } from "node:path";
import { promises as fsp } from "node:fs";
import { readTranscriptsSince } from "@/lib/granola/local-db";
import { hyperAsk, hyperCorrect, hyperListOpenQuestions } from "@/lib/hyper/cli-client";
import { getAudit, type IAuditLog } from "@/lib/audit-log";
import { env } from "@/lib/env";
// C#19: cross-process lock for the reconciliation cycle. We import the
// OS-level lock helper read-only — the daemon writes to its own state
// file, and we just need a separate `.lock` file for the entire
// read/compare/apply/write cycle.
import { withOsFileLock } from "@/lib/file-lock";
import { compareSources } from "./comparator";
import { readSettings, type ReconciliationSettings } from "./settings";
import { readState, writeState, defaultStatePath, todayYMD, type ReconciliationState } from "./state";
import type { ReconciliationProposal } from "./types";

/**
 * [BUG_AUDIT #125] Durable queue file for pending-approval proposals.
 * Each line is `{ proposal, queuedAt, cycleStartedAt }` JSON. Cursor
 * advance is gated on the file write succeeding so a sqlite blip in
 * the audit log can never strand a proposal.
 */
function pendingApprovalQueueFile(): string {
  return join(env.HOME, ".openclaw", "dashboard", "reconciliation", "pending-approval.jsonl");
}

async function persistPendingApprovals(
  proposals: ReconciliationProposal[],
  cycleStartedAt: string,
): Promise<void> {
  if (proposals.length === 0) return;
  const path = pendingApprovalQueueFile();
  await fsp.mkdir(dirname(path), { recursive: true });
  const lines = proposals.map((p) =>
    JSON.stringify({
      proposal: {
        ...p,
        evidence: p.evidence.map((e) => ({ ...e, snippet: e.snippet.slice(0, 500) })),
      },
      queuedAt: new Date().toISOString(),
      cycleStartedAt,
    }),
  );
  await fsp.appendFile(path, lines.join("\n") + "\n", "utf8");
}

/** Test seam: location of the durable pending-approval queue. */
export function __pendingApprovalQueueFileForTests(): string {
  return pendingApprovalQueueFile();
}

/**
 * [BUG_AUDIT #028] Pure helper: returns true iff the cursor (lastCycleAt)
 * should be advanced after a correction cycle. The cursor is held back when
 * any correction failed so the daemon retries the same source window next tick.
 */
export function shouldAdvanceCursor(opts: {
  proposals: Array<{ memoryRef: string; kind: string; confidence: number }>;
  applyResults: Array<{ memoryRef: string; ok: boolean }>;
}): boolean {
  if (opts.applyResults.length === 0) return true;
  return opts.applyResults.every((r) => r.ok);
}

/** Default bridge base URL — override via APPROVAL_BRIDGE_BASE_URL env var. */
const BRIDGE_BASE_URL =
  process.env.APPROVAL_BRIDGE_BASE_URL ?? "http://127.0.0.1:18791";

export interface EnqueueApprovalOpts {
  agent: string;
  prompt: string;
  context: string;
  token?: string;
  /** Injectable HTTP post function (defaults to global fetch). */
  httpPost?: (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;
}

/**
 * [BUG_AUDIT #029] POST a pending-approval entry to the bridge /approval
 * endpoint. The existing JSONL write is preserved as a local durability
 * channel; this call is an ADDITIONAL channel so approvals are not stranded
 * after the cursor moves past the source window.
 *
 * Inject `httpPost` in tests to avoid real network calls.
 */
export async function enqueueApproval(opts: EnqueueApprovalOpts): Promise<void> {
  const { agent, prompt, context, httpPost } = opts;
  const token =
    opts.token ?? process.env.APPROVAL_BRIDGE_TOKEN ?? "";
  const url = `${BRIDGE_BASE_URL}/approval`;
  const body = JSON.stringify({ agent, prompt, context, queuedAt: new Date().toISOString() });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  const poster = httpPost ?? fetch;
  const resp = await poster(url, { method: "POST", headers, body });
  if (!resp.ok) {
    throw new Error(
      `enqueueApproval: bridge returned HTTP ${resp.status} for ${url}`,
    );
  }
}

export interface CycleResult {
  ok: boolean;
  skipped: boolean;
  reason?: "paused" | "daily-cap" | "qwen-error" | "hyper-error" | "already-running";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  proposalsConsidered: number;
  proposalsApplied: number;
  questionsAnswered: number;
  error?: string;
}

export interface RunCycleDeps {
  readTranscripts?: typeof readTranscriptsSince;
  hyperAsk?: typeof hyperAsk;
  hyperCorrect?: typeof hyperCorrect;
  hyperListOpenQuestions?: typeof hyperListOpenQuestions;
  compareSources?: typeof compareSources;
  audit?: () => IAuditLog;
  readSettings?: () => Promise<ReconciliationSettings>;
  readState?: () => Promise<ReconciliationState>;
  writeState?: (s: ReconciliationState) => Promise<void>;
  readEmailDigest?: () => Promise<Array<{ source: "email"; ref: string; text: string }>>;
}

let inFlight = false;

async function defaultEmailDigest(
  minConfidence: number,
): Promise<Array<{ source: "email"; ref: string; text: string }>> {
  try {
    const { openLeadsDb } = await import("@/lib/leads/db");
    const dbPath = join(env.HOME, ".openclaw", "dashboard", "leads.sqlite");
    const db = openLeadsDb(dbPath);
    try {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const leads = db.listLeads({ limit: 200 });
      return leads
        .filter((l) => l.receivedAt >= cutoff && l.confidence >= minConfidence)
        .map((l) => ({
          source: "email" as const,
          ref: l.id,
          text: `${l.subject}\n${l.bodyText.slice(0, 500)}`,
        }));
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn("[reconciliation] email digest unavailable:", (err as Error).message);
    return [];
  }
}

/**
 * C#19: per-cycle cross-process lock. The state file is written via
 * atomic rename, but the read→compare→apply→write WINDOW is not
 * atomic — two processes could both read identical counters, both
 * call hyperCorrect, then last-writer-wins the state file. The
 * `inFlight` boolean only guards within ONE Node process. Using
 * `withOsFileLock` on a sibling `.lock` file gives us OS-level
 * mutual exclusion across processes.
 */
function reconciliationLockFile(): string {
  // Lock file lives next to the state file so it shares the same
  // directory permissions and lifetime as the rest of reconciliation
  // state.
  return defaultStatePath();
}

export async function runCycle(deps: RunCycleDeps = {}): Promise<CycleResult> {
  const startedAt = new Date().toISOString();

  if (inFlight) {
    const now = new Date().toISOString();
    return { ok: true, skipped: true, reason: "already-running", startedAt, finishedAt: now, durationMs: 0, proposalsConsidered: 0, proposalsApplied: 0, questionsAnswered: 0 };
  }

  inFlight = true;
  try {
    // C#19: wrap the entire read/compare/apply/write window in a
    // cross-process advisory lock so a cron + manual trigger don't
    // race the daily caps. Lock timeout is generous (30s) because the
    // cycle includes Lambda model calls.
    return await withOsFileLock(
      reconciliationLockFile(),
      () => _runCycleInner(startedAt, deps),
      { timeoutMs: 30_000 },
    );
  } catch (err) {
    // C#19: ONLY convert known `withOsFileLock` timeout errors to
    // "already-running". Other errors (write failures, runtime bugs,
    // hyperCorrect/audit exceptions that escaped the inner cycle) must
    // surface — masking them as lock contention silently swallows
    // real failures.
    const message = (err as Error)?.message ?? "";
    const isLockTimeout = /withOsFileLock:\s*timed out waiting/i.test(message);
    const now = new Date().toISOString();
    if (isLockTimeout) {
      return {
        ok: true,
        skipped: true,
        reason: "already-running",
        startedAt,
        finishedAt: now,
        durationMs: Date.parse(now) - Date.parse(startedAt),
        proposalsConsidered: 0,
        proposalsApplied: 0,
        questionsAnswered: 0,
        error: message,
      };
    }
    throw err;
  } finally {
    inFlight = false;
  }
}

/** [BUG_AUDIT #038] Sentinel thrown by fetchGranolaFacts when the
 * transcript source fails. The cycle catches this and returns
 * `ok:false, skipped:true` WITHOUT advancing `state.lastCycleAt` so the
 * next cycle re-attempts the same window instead of permanently
 * skipping it. */
class GranolaSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GranolaSourceError";
  }
}

async function fetchGranolaFacts(
  deps: RunCycleDeps,
  since: string,
): Promise<Array<{ source: "granola"; ref: string; text: string }>> {
  const _readTranscripts = deps.readTranscripts ?? readTranscriptsSince;
  try {
    const transcripts = await _readTranscripts(since);
    return transcripts.map((t) => ({
      source: "granola" as const,
      ref: t.id,
      text: `${t.title}\n${t.text.slice(0, 5000)}`,
    }));
  } catch (err) {
    // [BUG_AUDIT #038] DO NOT swallow into []. Granola is a required
    // source; converting a read failure into "no facts" then advancing
    // `lastCycleAt` permanently skips the failed window. Throw a typed
    // error so the outer cycle can mark the run failed and leave the
    // cursor untouched for retry on the next tick.
    console.warn("[reconciliation] granola read failed:", (err as Error).message);
    throw new GranolaSourceError((err as Error).message);
  }
}

async function fetchEmailFacts(
  deps: RunCycleDeps,
  settings: ReconciliationSettings,
): Promise<Array<{ source: "email"; ref: string; text: string }>> {
  const _readEmailDigest =
    deps.readEmailDigest ?? (() => defaultEmailDigest(settings.emailDigestMinConfidence));
  try {
    return await _readEmailDigest();
  } catch (err) {
    console.warn("[reconciliation] email digest failed:", (err as Error).message);
    return [];
  }
}

async function fetchHyperContext(
  deps: RunCycleDeps,
): Promise<{ facts: Array<{ ref: string; text: string }>; openQuestions: string[] }> {
  const _hyperAsk = deps.hyperAsk ?? hyperAsk;
  const _hyperListOpenQuestions = deps.hyperListOpenQuestions ?? hyperListOpenQuestions;
  const [factsRaw, questions] = await Promise.all([
    _hyperAsk("dump all current facts in your memory"),
    _hyperListOpenQuestions(),
  ]);
  return {
    facts: [{ ref: "hyper://memory/dump", text: factsRaw }],
    openQuestions: questions,
  };
}

async function _runCycleInner(startedAt: string, deps: RunCycleDeps): Promise<CycleResult> {
  const _readSettings = deps.readSettings ?? readSettings;
  const _readState = deps.readState ?? readState;
  const _writeState = deps.writeState ?? writeState;
  const _audit = deps.audit ?? (() => getAudit());
  const _hyperCorrect = deps.hyperCorrect ?? hyperCorrect;
  const _compareSources = deps.compareSources ?? compareSources;

  function finish(partial: Omit<CycleResult, "startedAt" | "finishedAt" | "durationMs">): CycleResult {
    const finishedAt = new Date().toISOString();
    return { ...partial, startedAt, finishedAt, durationMs: Date.parse(finishedAt) - Date.parse(startedAt) };
  }

  const [settings, state] = await Promise.all([_readSettings(), _readState()]);

  if (!state.enabled) {
    return finish({ ok: true, skipped: true, reason: "paused", proposalsConsidered: 0, proposalsApplied: 0, questionsAnswered: 0 });
  }

  const today = todayYMD();
  if (state.cyclesTodayResetDate !== today) {
    state.cyclesToday = 0;
    state.autoCorrectsToday = 0;
    state.hyperQuestionsAnsweredToday = 0;
    state.cyclesTodayResetDate = today;
  }

  const dailyCap = settings.maxAutoCorrectsPerDay;
  if (state.autoCorrectsToday >= dailyCap) {
    await _writeState(state);
    return finish({ ok: true, skipped: true, reason: "daily-cap", proposalsConsidered: 0, proposalsApplied: 0, questionsAnswered: 0 });
  }

  const sinceDefault = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  // [BUG_AUDIT #038] Do NOT advance `lastCycleAt` when the granola read
  // fails — the failed window must be retryable on the next tick.
  let granolaFacts: Array<{ source: "granola"; ref: string; text: string }>;
  try {
    granolaFacts = await fetchGranolaFacts(deps, state.lastCycleAt ?? sinceDefault);
  } catch (err) {
    if (err instanceof GranolaSourceError) {
      const msg = err.message;
      state.lastError = `granola: ${msg}`;
      // Persist `lastError` only — leave `lastCycleAt` untouched.
      await _writeState(state);
      return finish({
        ok: false,
        skipped: true,
        reason: "qwen-error", // bucket as a transient cycle failure
        error: msg,
        proposalsConsidered: 0,
        proposalsApplied: 0,
        questionsAnswered: 0,
      });
    }
    throw err;
  }
  const emailFacts = await fetchEmailFacts(deps, settings);

  let hyperFacts: Array<{ ref: string; text: string }> = [];
  let hyperOpenQuestions: string[] = [];
  try {
    const hyper = await fetchHyperContext(deps);
    hyperFacts = hyper.facts;
    hyperOpenQuestions = hyper.openQuestions;
  } catch (err) {
    const msg = (err as Error).message;
    state.lastError = msg;
    await _writeState(state);
    return finish({ ok: false, skipped: true, reason: "hyper-error", error: msg, proposalsConsidered: 0, proposalsApplied: 0, questionsAnswered: 0 });
  }

  const groundTruth = [
    ...granolaFacts,
    ...emailFacts,
  ];

  let proposals: ReconciliationProposal[] = [];
  try {
    proposals = await _compareSources({
      hyperFacts,
      hyperOpenQuestions,
      groundTruth,
      maxProposals: settings.maxAutoCorrectsPerCycle,
    });
  } catch (err) {
    const msg = (err as Error).message;
    state.lastError = msg;
    _audit().record({
      id: `reconciliation:error:${Date.now()}:qwen`,
      sessionId: "reconciliation-cycle",
      parentId: null,
      timestamp: new Date().toISOString(),
      actor: "daemon",
      actionType: "reconciliation-error",
      text: `[reconciliation] compareSources failed: ${msg}`,
      raw: { error: msg },
    });
    await _writeState(state);
    return finish({ ok: false, skipped: true, reason: "qwen-error", error: msg, proposalsConsidered: 0, proposalsApplied: 0, questionsAnswered: 0 });
  }

  const threshold = settings.autoCorrectConfidenceThreshold;
  const eligible = proposals
    .filter((p) => p.confidence >= threshold)
    .slice(0, settings.maxAutoCorrectsPerCycle);

  let applied = 0;
  let answered = 0;

  // C#18 (CRITICAL): when external-input human approval is required, we
  // do NOT auto-apply ANY proposal — instead each eligible proposal is
  // recorded as a pending audit event for human review. Hyper memory is
  // never silently mutated by an attacker who can write a Granola
  // transcript or send an email.
  if (settings.requireHumanApprovalForExternal) {
    // [BUG_AUDIT #125] Persist eligible proposals to a durable queue
    // BEFORE recording the audit event AND before advancing the cursor.
    // Pre-fix the audit-only path swallowed audit.record failures and
    // then advanced `lastCycleAt`, so a transient sqlite/EIO failure
    // permanently dropped the proposal — neither applied nor queued.
    // Now: write to disk first; if the queue write fails, do NOT
    // advance the cursor so the next cycle re-proposes.
    try {
      await persistPendingApprovals(eligible, startedAt);
    } catch (queueErr) {
      const qm = (queueErr as Error).message;
      console.warn(
        `[reconciliation] could not persist pending-approval proposals; cursor not advanced:`,
        qm,
      );
      state.lastError = `pending-approval queue write failed: ${qm}`;
      await _writeState(state);
      return finish({
        ok: false,
        skipped: true,
        reason: "qwen-error",
        error: qm,
        proposalsConsidered: proposals.length,
        proposalsApplied: 0,
        questionsAnswered: 0,
      });
    }
    let allAuditsOk = true;
    for (let i = 0; i < eligible.length; i++) {
      const proposal = eligible[i];
      try {
        _audit().record({
          id: `reconciliation:pending-approval:${Date.parse(startedAt)}:${i}`,
          sessionId: "reconciliation-cycle",
          parentId: null,
          timestamp: new Date().toISOString(),
          actor: "daemon",
          actionType: "reconciliation-pending-approval",
          text: `[reconciliation] proposal awaiting human approval: ${proposal.kind} ${proposal.memoryRef}: ${proposal.reason}`,
          raw: {
            ...proposal,
            evidence: proposal.evidence.map((e) => ({ ...e, snippet: e.snippet.slice(0, 200) })),
          },
        });
      } catch (auditErr) {
        allAuditsOk = false;
        console.warn(`[reconciliation] audit.record (pending) failed:`, (auditErr as Error).message);
      }
      // [BUG_AUDIT #029] ALSO enqueue to the bridge as an additional durability
      // channel. The JSONL write above is preserved; bridge enqueue is best-effort
      // so a bridge outage does not fail the cycle.
      try {
        await enqueueApproval({
          agent: "reconcile",
          prompt: `Approve ${proposal.kind} of ${proposal.memoryRef}?`,
          context: proposal.reason,
        });
      } catch (bridgeErr) {
        console.warn(
          `[reconciliation] enqueueApproval failed (best-effort):`,
          (bridgeErr as Error).message,
        );
      }
    }
    // The queue write succeeded (proposals are durable). The audit log
    // is best-effort here — proposals are recoverable from the queue
    // file even if the audit DB blipped.
    void allAuditsOk;
    state.lastCycleAt = startedAt;
    state.cyclesToday++;
    await _writeState(state);
    return finish({
      ok: true,
      skipped: false,
      proposalsConsidered: proposals.length,
      proposalsApplied: 0,
      questionsAnswered: 0,
    });
  }

  // [BUG_AUDIT #028] Track per-proposal apply results so shouldAdvanceCursor
  // can hold lastCycleAt when any correction failed, allowing retry next tick.
  const applyResults: Array<{ memoryRef: string; ok: boolean }> = [];

  for (let i = 0; i < eligible.length; i++) {
    const proposal = eligible[i];
    try {
      const result = await _hyperCorrect(proposal.memoryRef, proposal.newValue, proposal.reason);
      if (!result.ok) {
        throw new Error("hyperCorrect returned ok=false");
      }
      applyResults.push({ memoryRef: proposal.memoryRef, ok: true });
      const kind = proposal.kind;
      if (kind === "answer") {
        answered++;
        state.hyperQuestionsAnsweredToday++;
      } else {
        applied++;
        state.autoCorrectsToday++;
      }
      const auditRaw = {
        ...proposal,
        evidence: proposal.evidence.map((e) => ({ ...e, snippet: e.snippet.slice(0, 200) })),
      };
      try {
        _audit().record({
          id: `reconciliation:${kind}:${Date.parse(startedAt)}:${i}`,
          sessionId: "reconciliation-cycle",
          parentId: null,
          timestamp: new Date().toISOString(),
          actor: "daemon",
          actionType: kind === "correct" ? "reconciliation-correct" : "reconciliation-answer",
          text: `[reconciliation] ${proposal.kind} ${proposal.memoryRef}: ${proposal.reason}`,
          raw: auditRaw,
        });
      } catch (auditErr) {
        console.warn(`[reconciliation] audit.record failed:`, (auditErr as Error).message);
      }
    } catch (err) {
      const msg = (err as Error).message;
      applyResults.push({ memoryRef: proposal.memoryRef, ok: false });
      console.warn(`[reconciliation] hyperCorrect failed for ${proposal.memoryRef}:`, msg);
      _audit().record({
        id: `reconciliation:error:${Date.parse(startedAt)}:${i}`,
        sessionId: "reconciliation-cycle",
        parentId: null,
        timestamp: new Date().toISOString(),
        actor: "daemon",
        actionType: "reconciliation-error",
        text: `[reconciliation] hyperCorrect failed for ${proposal.memoryRef}: ${msg}`,
        raw: { proposal, error: msg },
      });
    }
  }

  // [BUG_AUDIT #028] Only advance the cursor when all corrections succeeded.
  // If any hyperCorrect call failed, hold lastCycleAt so the next tick retries
  // the same source window — failed corrections won't silently be skipped.
  if (shouldAdvanceCursor({ proposals: eligible, applyResults })) {
    state.lastCycleAt = startedAt;
    state.cyclesToday++;
  }
  await _writeState(state);

  return finish({
    ok: true,
    skipped: false,
    proposalsConsidered: proposals.length,
    proposalsApplied: applied,
    questionsAnswered: answered,
  });
}
