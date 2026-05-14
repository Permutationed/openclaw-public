// BUG_AUDIT #048 — pre-existing marker file should not count as completion.

import { test, expect, describe } from "bun:test";
import { isMarkerHit, type MarkerBaseline } from "../codex-puppet";

const baselineMissing: MarkerBaseline = { exists: false, mtimeMs: 0, content: "" };

describe("isMarkerHit — BUG_AUDIT #048 marker baseline", () => {
  test("no marker text, file did not exist before run, now non-empty -> hit", () => {
    expect(
      isMarkerHit(baselineMissing, { exists: true, mtimeMs: 1, content: "done" }, undefined),
    ).toBe(true);
  });

  test("no marker text, file did not exist before run, still missing -> miss", () => {
    expect(
      isMarkerHit(baselineMissing, { exists: false, mtimeMs: 0, content: "" }, undefined),
    ).toBe(false);
  });

  test("no marker text, file did not exist before run, still empty -> miss", () => {
    expect(
      isMarkerHit(baselineMissing, { exists: true, mtimeMs: 1, content: "   \n" }, undefined),
    ).toBe(false);
  });

  test("no marker text, file existed with same content + same mtime -> miss (stale)", () => {
    const baseline: MarkerBaseline = { exists: true, mtimeMs: 100, content: "old" };
    expect(
      isMarkerHit(baseline, { exists: true, mtimeMs: 100, content: "old" }, undefined),
    ).toBe(false);
  });

  test("no marker text, file existed but mtime advanced -> hit", () => {
    const baseline: MarkerBaseline = { exists: true, mtimeMs: 100, content: "old" };
    expect(
      isMarkerHit(baseline, { exists: true, mtimeMs: 101, content: "old" }, undefined),
    ).toBe(true);
  });

  test("no marker text, file existed and content changed (same mtime, e.g. low-res fs) -> hit", () => {
    const baseline: MarkerBaseline = { exists: true, mtimeMs: 100, content: "old" };
    expect(
      isMarkerHit(baseline, { exists: true, mtimeMs: 100, content: "fresh" }, undefined),
    ).toBe(true);
  });

  test("marker text required, baseline missing, marker now present -> hit", () => {
    expect(
      isMarkerHit(
        baselineMissing,
        { exists: true, mtimeMs: 1, content: "STARTED ABCDEF DONE" },
        "ABCDEF",
      ),
    ).toBe(true);
  });

  test("marker text required, marker not present in current content -> miss", () => {
    expect(
      isMarkerHit(
        baselineMissing,
        { exists: true, mtimeMs: 1, content: "no marker here" },
        "ABCDEF",
      ),
    ).toBe(false);
  });

  test("BUG_AUDIT #048 regression: marker text already present before run + no mtime change -> miss (stale)", () => {
    const baseline: MarkerBaseline = { exists: true, mtimeMs: 100, content: "leftover ABCDEF leftover" };
    expect(
      isMarkerHit(
        baseline,
        { exists: true, mtimeMs: 100, content: "leftover ABCDEF leftover" },
        "ABCDEF",
      ),
    ).toBe(false);
  });

  test("marker text already present but mtime advanced -> hit (file rewritten this run)", () => {
    const baseline: MarkerBaseline = { exists: true, mtimeMs: 100, content: "leftover ABCDEF" };
    expect(
      isMarkerHit(
        baseline,
        { exists: true, mtimeMs: 101, content: "leftover ABCDEF" },
        "ABCDEF",
      ),
    ).toBe(true);
  });
});
