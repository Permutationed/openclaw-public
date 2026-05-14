import { describe, test, expect } from "bun:test";
import type { ReconciliationProposal } from "../types";
import type { ReconciliationState } from "../state";
import type { ReconciliationSettings } from "../settings";
import type { IAuditLog } from "@/lib/audit-log";
import type { SessionEvent } from "@/lib/types";
import { runCycle } from "../daemon";

// ── Helpers ──────────────────────────────────────────────────────────────────

const TODAY = new Date().toISOString().slice(0, 10);

function baseSettings(): ReconciliationSettings {
  return {
    cycleIntervalMinutes: 15,
    maxAutoCorrectsPerCycle: 10,
    maxAutoCorrectsPerDay: 80,
    autoCorrectConfidenceThreshold: 0.85,
    emailDigestMinConfidence: 0.5,
    // C#18: tests that exercise the auto-apply path opt out of the
    // human-approval gate. The production default is `true`; we
    // verify that path in a dedicated test below.
    requireHumanApprovalForExternal: false,
  };
}

function baseState(overrides: Partial<ReconciliationState> = {}): ReconciliationState {
  return {
    enabled: true,
    lastCycleAt: null,
    cyclesToday: 0,
    cyclesTodayResetDate: TODAY,
    autoCorrectsToday: 0,
    hyperQuestionsAnsweredToday: 0,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<ReconciliationProposal> = {}): ReconciliationProposal {
  return {
    kind: "correct",
    memoryRef: "hyper://team/ceo",
    oldValue: "Alice",
    newValue: "Bob",
    reason: "transcript says Bob is CEO",
    evidence: [{ source: "granola", ref: "g1", snippet: "Bob is CEO" }],
    confidence: 0.9,
    ...overrides,
  };
}

function makeAudit(): { log: IAuditLog; events: SessionEvent[] } {
  const events: SessionEvent[] = [];
  const log: IAuditLog = {
    record: (e) => { events.push(e); return true; },
    has: () => false,
    recent: () => [],
    recentSince: () => [],
    bySession: () => [],
    countSince: () => 0,
    countDistinctSessionsSince: () => 0,
    countByActor: () => ({}),
    search: () => [],
    getWatcherOffset: () => 0,
    setWatcherOffset: () => undefined,
    allWatcherOffsets: () => ({}),
  };
  return { log, events };
}

function baseDeps(overrides: Parameters<typeof runCycle>[0] = {}): Parameters<typeof runCycle>[0] {
  const { log } = makeAudit();
  return {
    readSettings: async () => baseSettings(),
    readState: async () => baseState(),
    writeState: async () => {},
    audit: () => log,
    readTranscripts: async () => [],
    hyperAsk: async () => "fact1\nfact2",
    hyperListOpenQuestions: async () => ["Q1?"],
    hyperCorrect: async () => ({ ok: true }),
    compareSources: async () => [],
    readEmailDigest: async () => [],
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("runCycle — paused", () => {
  test("skips when state.enabled === false", async () => {
    const result = await runCycle(baseDeps({
      readState: async () => baseState({ enabled: false }),
    }));
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("paused");
    expect(result.ok).toBe(true);
  });
});

describe("runCycle — daily counter rollover", () => {
  test("resets counters when cyclesTodayResetDate is yesterday", async () => {
    const written: ReconciliationState[] = [];
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const stale = baseState({
      cyclesTodayResetDate: yesterday,
      cyclesToday: 5,
      autoCorrectsToday: 20,
      hyperQuestionsAnsweredToday: 3,
    });
    const result = await runCycle(baseDeps({
      readState: async () => stale,
      writeState: async (s) => { written.push(s); },
    }));
    expect(result.skipped).toBe(false);
    const saved = written[written.length - 1]!;
    expect(saved.cyclesTodayResetDate).toBe(TODAY);
    expect(saved.autoCorrectsToday).toBe(0);
    expect(saved.hyperQuestionsAnsweredToday).toBe(0);
  });
});

describe("runCycle — daily cap", () => {
  test("skips with daily-cap when autoCorrectsToday >= maxAutoCorrectsPerDay", async () => {
    const result = await runCycle(baseDeps({
      readState: async () => baseState({ autoCorrectsToday: 80 }),
      readSettings: async () => ({ ...baseSettings(), maxAutoCorrectsPerDay: 80 }),
    }));
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("daily-cap");
  });

  test("does NOT skip when autoCorrectsToday is one below the cap", async () => {
    const result = await runCycle(baseDeps({
      readState: async () => baseState({ autoCorrectsToday: 79 }),
      readSettings: async () => ({ ...baseSettings(), maxAutoCorrectsPerDay: 80 }),
    }));
    expect(result.skipped).toBe(false);
  });
});

describe("runCycle — inFlight lock", () => {
  test("second concurrent call returns {skipped:true, reason:'already-running'}", async () => {
    let resolveHyperAsk!: (value: string) => void;
    const hyperAskPromise = new Promise<string>((resolve) => {
      resolveHyperAsk = resolve;
    });

    const firstCyclePromise = runCycle(baseDeps({
      hyperAsk: () => hyperAskPromise,
    }));

    const secondResult = await runCycle(baseDeps());

    expect(secondResult.skipped).toBe(true);
    expect(secondResult.reason).toBe("already-running");

    resolveHyperAsk("facts");
    await firstCyclePromise;
  });
});

describe("runCycle — confidence threshold", () => {
  test("calls hyperCorrect ONLY for proposals with confidence >= threshold", async () => {
    const corrected: string[] = [];
    const proposals = [
      makeProposal({ memoryRef: "hyper://a", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://b", confidence: 0.7 }),
      makeProposal({ memoryRef: "hyper://c", confidence: 0.85 }),
    ];
    const result = await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async (ref) => { corrected.push(ref); return { ok: true }; },
      readSettings: async () => ({ ...baseSettings(), autoCorrectConfidenceThreshold: 0.85 }),
    }));
    expect(corrected).toContain("hyper://a");
    expect(corrected).toContain("hyper://c");
    expect(corrected).not.toContain("hyper://b");
    expect(result.proposalsApplied).toBe(2);
  });
});

describe("runCycle — maxAutoCorrectsPerCycle cap", () => {
  test("applies at most maxAutoCorrectsPerCycle proposals", async () => {
    const corrected: string[] = [];
    const proposals = Array.from({ length: 50 }, (_, i) =>
      makeProposal({ memoryRef: `hyper://item${i}`, confidence: 0.95 }),
    );
    const result = await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async (ref) => { corrected.push(ref); return { ok: true }; },
      readSettings: async () => ({ ...baseSettings(), maxAutoCorrectsPerCycle: 10 }),
    }));
    expect(corrected.length).toBe(10);
    expect(result.proposalsApplied).toBe(10);
  });
});

describe("runCycle — audit logging", () => {
  test("audit-logs every applied proposal", async () => {
    const { log, events } = makeAudit();
    const proposals = [
      makeProposal({ memoryRef: "hyper://x", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://y", confidence: 0.9 }),
    ];
    await runCycle(baseDeps({
      compareSources: async () => proposals,
      audit: () => log,
    }));
    const applied = events.filter((e) => e.actionType === "reconciliation-correct");
    expect(applied.length).toBe(2);
    expect(applied[0]!.actor).toBe("daemon");
  });

  test("audit-logs reconciliation-error on per-proposal hyperCorrect failure", async () => {
    const { log, events } = makeAudit();
    const proposals = [makeProposal({ memoryRef: "hyper://fail", confidence: 0.9 })];
    await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async () => { throw new Error("network error"); },
      audit: () => log,
    }));
    const errors = events.filter((e) => e.actionType === "reconciliation-error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  test("audit-logs reconciliation-answer for kind=answer proposals", async () => {
    const { log, events } = makeAudit();
    const proposals = [makeProposal({ kind: "answer", memoryRef: "hyper://q1", confidence: 0.95 })];
    await runCycle(baseDeps({
      compareSources: async () => proposals,
      audit: () => log,
    }));
    const answers = events.filter((e) => e.actionType === "reconciliation-answer");
    expect(answers.length).toBe(1);
  });
});

describe("runCycle — hyper-error", () => {
  test("returns skipped=true with reason=hyper-error when hyperAsk throws", async () => {
    const written: ReconciliationState[] = [];
    const result = await runCycle(baseDeps({
      hyperAsk: async () => { throw new Error("hyper down"); },
      writeState: async (s) => { written.push(s); },
    }));
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("hyper-error");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/hyper down/);
    expect(written.length).toBeGreaterThan(0);
    expect(written[written.length - 1]!.lastError).toMatch(/hyper down/);
  });

  test("returns skipped=true with reason=hyper-error when hyperListOpenQuestions throws", async () => {
    const result = await runCycle(baseDeps({
      hyperListOpenQuestions: async () => { throw new Error("questions broken"); },
    }));
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("hyper-error");
  });
});

describe("runCycle — qwen-error", () => {
  test("returns skipped=true with reason=qwen-error when compareSources throws", async () => {
    const { log, events } = makeAudit();
    const written: ReconciliationState[] = [];
    const result = await runCycle(baseDeps({
      compareSources: async () => { throw new Error("qwen timeout"); },
      audit: () => log,
      writeState: async (s) => { written.push(s); },
    }));
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("qwen-error");
    expect(result.ok).toBe(false);
    const errors = events.filter((e) => e.actionType === "reconciliation-error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });
});

describe("runCycle — partial hyperCorrect failures", () => {
  test("continues to next proposal when one hyperCorrect fails", async () => {
    const corrected: string[] = [];
    const proposals = [
      makeProposal({ memoryRef: "hyper://ok1", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://fail", confidence: 0.9 }),
      makeProposal({ memoryRef: "hyper://ok2", confidence: 0.9 }),
    ];
    const result = await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async (ref) => {
        if (ref === "hyper://fail") throw new Error("transient error");
        corrected.push(ref);
        return { ok: true };
      },
    }));
    expect(corrected).toContain("hyper://ok1");
    expect(corrected).toContain("hyper://ok2");
    expect(result.proposalsApplied).toBe(2);
  });
});

describe("runCycle — granola error tolerance (BUG_AUDIT #038)", () => {
  test("granola read failure surfaces as a retryable cycle failure (cursor NOT advanced)", async () => {
    // [BUG_AUDIT #038] Pre-fix: granola failures collapsed to empty
    // facts and the cycle reported ok:true while advancing
    // `lastCycleAt`, permanently skipping the failed window. Now we
    // fail closed: ok:false, skipped:true, and `lastCycleAt` stays
    // unchanged so the next tick re-attempts the same window.
    const writes: ReconciliationState[] = [];
    const result = await runCycle(baseDeps({
      readTranscripts: async () => {
        throw new Error("granola db missing");
      },
      writeState: async (s) => {
        writes.push({ ...s });
      },
    }));
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(true);
    // The state we wrote must NOT have advanced lastCycleAt.
    const last = writes[writes.length - 1];
    expect(last).toBeDefined();
    // baseDeps starts with lastCycleAt: null. The cycle must NOT have
    // advanced it to a fresh ISO timestamp.
    expect(last!.lastCycleAt).toBeNull();
    // lastError must be populated so operators can see WHY.
    expect(last!.lastError).toContain("granola");
  });
});

describe("runCycle — state persistence", () => {
  test("writes state with updated lastCycleAt at end of cycle", async () => {
    const written: ReconciliationState[] = [];
    await runCycle(baseDeps({
      writeState: async (s) => { written.push({ ...s }); },
    }));
    expect(written.length).toBeGreaterThan(0);
    const last = written[written.length - 1]!;
    expect(last.lastCycleAt).not.toBe(null);
    expect(last.cyclesToday).toBe(1);
  });

  test("increments hyperQuestionsAnsweredToday for kind=answer proposals", async () => {
    const written: ReconciliationState[] = [];
    const proposals = [
      makeProposal({ kind: "answer", memoryRef: "hyper://q1", confidence: 0.95 }),
      makeProposal({ kind: "answer", memoryRef: "hyper://q2", confidence: 0.95 }),
    ];
    await runCycle(baseDeps({
      compareSources: async () => proposals,
      writeState: async (s) => { written.push({ ...s }); },
    }));
    const last = written[written.length - 1]!;
    expect(last.hyperQuestionsAnsweredToday).toBe(2);
    expect(last.autoCorrectsToday).toBe(0);
  });
});

describe("runCycle — C#18 human-approval gate", () => {
  test("requireHumanApprovalForExternal=true: NO auto-apply, proposals are audit-logged for review", async () => {
    const { log, events } = makeAudit();
    const corrected: string[] = [];
    const proposals = [
      makeProposal({ memoryRef: "hyper://x", confidence: 0.95 }),
      makeProposal({ memoryRef: "hyper://y", confidence: 0.95 }),
    ];
    const result = await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async (ref) => { corrected.push(ref); return { ok: true }; },
      readSettings: async () => ({ ...baseSettings(), requireHumanApprovalForExternal: true }),
      audit: () => log,
    }));
    // Hyper memory must NOT be touched.
    expect(corrected).toEqual([]);
    expect(result.proposalsApplied).toBe(0);
    // Each proposal becomes a pending-approval audit event.
    const pending = events.filter((e) => e.actionType === "reconciliation-pending-approval");
    expect(pending.length).toBe(2);
  });

  test("requireHumanApprovalForExternal=false: auto-apply still works (opt-out path)", async () => {
    const corrected: string[] = [];
    const proposals = [
      makeProposal({ memoryRef: "hyper://x", confidence: 0.95 }),
    ];
    const result = await runCycle(baseDeps({
      compareSources: async () => proposals,
      hyperCorrect: async (ref) => { corrected.push(ref); return { ok: true }; },
      readSettings: async () => ({ ...baseSettings(), requireHumanApprovalForExternal: false }),
    }));
    expect(corrected).toEqual(["hyper://x"]);
    expect(result.proposalsApplied).toBe(1);
  });
});
