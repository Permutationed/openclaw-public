import { describe, test, expect } from "bun:test";
import { shouldAdvanceCursor } from "../daemon";

describe("shouldAdvanceCursor (BUG_AUDIT #028)", () => {
  test("returns true when all corrections succeeded", () => {
    const proposals = [
      { memoryRef: "ref1", kind: "correct" as const, confidence: 0.9 },
      { memoryRef: "ref2", kind: "correct" as const, confidence: 0.95 },
    ];
    const applyResults = [
      { memoryRef: "ref1", ok: true },
      { memoryRef: "ref2", ok: true },
    ];
    expect(shouldAdvanceCursor({ proposals, applyResults })).toBe(true);
  });

  test("returns false when any correction failed", () => {
    const proposals = [
      { memoryRef: "ref1", kind: "correct" as const, confidence: 0.9 },
      { memoryRef: "ref2", kind: "correct" as const, confidence: 0.95 },
    ];
    const applyResults = [
      { memoryRef: "ref1", ok: true },
      { memoryRef: "ref2", ok: false },
    ];
    expect(shouldAdvanceCursor({ proposals, applyResults })).toBe(false);
  });

  test("returns true when no proposals were attempted", () => {
    expect(shouldAdvanceCursor({ proposals: [], applyResults: [] })).toBe(true);
  });

  test("returns false when answer (kind=answer) fails", () => {
    const proposals = [
      { memoryRef: "ref1", kind: "answer" as const, confidence: 0.9 },
    ];
    const applyResults = [
      { memoryRef: "ref1", ok: false },
    ];
    expect(shouldAdvanceCursor({ proposals, applyResults })).toBe(false);
  });

  test("returns true when no failed results exist even with proposals", () => {
    const proposals = [
      { memoryRef: "ref1", kind: "correct" as const, confidence: 0.9 },
    ];
    const applyResults = [{ memoryRef: "ref1", ok: true }];
    expect(shouldAdvanceCursor({ proposals, applyResults })).toBe(true);
  });
});
