import { test, expect, describe } from "bun:test";
import {
  recordAutoGrant,
  effectiveMode,
  ANOMALY_THRESHOLD,
  type PermissionState,
} from "../state";

function fresh(): PermissionState {
  return {
    mode: "auto",
    allowlist: ["com.openai.Codex"],
    automationAccess: "granted",
    anomalyBrake: { disabledUntil: null, recentGrants: [] },
  };
}

describe("recordAutoGrant", () => {
  test("first grant does not trip the brake", () => {
    const r = recordAutoGrant(fresh(), 0);
    expect(r.tripped).toBe(false);
    expect(r.state.anomalyBrake.recentGrants).toEqual([0]);
    expect(r.state.anomalyBrake.disabledUntil).toBeNull();
  });

  test(`tripping at exactly ${ANOMALY_THRESHOLD} grants in 60s`, () => {
    // After the off-by-one fix, ANOMALY_THRESHOLD now matches what an
    // operator would expect: the 3rd grant in the window trips the brake.
    let s = fresh();
    let lastResult = recordAutoGrant(s, 0);
    s = lastResult.state;
    expect(lastResult.tripped).toBe(false);
    // Fire (ANOMALY_THRESHOLD - 1) more — total = ANOMALY_THRESHOLD.
    for (let i = 1; i < ANOMALY_THRESHOLD; i++) {
      lastResult = recordAutoGrant(s, i * 1000);
      s = lastResult.state;
    }
    expect(lastResult.tripped).toBe(true);
    expect(lastResult.state.anomalyBrake.disabledUntil).not.toBeNull();
    // And one fewer grant must NOT trip.
    s = fresh();
    let r = recordAutoGrant(s, 0);
    s = r.state;
    for (let i = 1; i < ANOMALY_THRESHOLD - 1; i++) {
      r = recordAutoGrant(s, i * 1000);
      s = r.state;
    }
    expect(r.tripped).toBe(false);
  });

  test("grants outside the 60s window are dropped", () => {
    let s = recordAutoGrant(fresh(), 0).state;
    s = recordAutoGrant(s, 1_000).state;
    s = recordAutoGrant(s, 70_000).state; // 70s later — older grants dropped
    expect(s.anomalyBrake.recentGrants).toEqual([70_000]);
  });

  test("once tripped, effectiveMode degrades auto → ask until disabledUntil", () => {
    let s = fresh();
    let last = recordAutoGrant(s, 0);
    s = last.state;
    for (let i = 1; i < ANOMALY_THRESHOLD; i++) {
      last = recordAutoGrant(s, i * 1000);
      s = last.state;
    }
    expect(last.tripped).toBe(true);
    const tripAt = last.state.anomalyBrake.disabledUntil
      ? Date.parse(last.state.anomalyBrake.disabledUntil)
      : 0;
    expect(effectiveMode(last.state, tripAt - 1)).toBe("ask");
    expect(effectiveMode(last.state, tripAt + 1_000)).toBe("auto");
  });
});
