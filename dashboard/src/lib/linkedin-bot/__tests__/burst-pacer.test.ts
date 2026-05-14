import { test, expect, describe } from "bun:test";
import { computeBurstDelayMs } from "../../pacer/burst";

describe("computeBurstDelayMs (Poisson burst pacer)", () => {
  test("disabled inputs fall back to a 60s delay so the runner doesn't busy-loop", () => {
    expect(computeBurstDelayMs(0, 60)).toBe(60_000);
    expect(computeBurstDelayMs(10, 0)).toBe(60_000);
    expect(computeBurstDelayMs(-5, 30)).toBe(60_000);
  });

  test("delays are not clamped by an artificial daily/rate ceiling", () => {
    const total = 10;
    const window = 100;
    const meanMs = (window / total) * 60_000;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < 5_000; i += 1) {
      const d = computeBurstDelayMs(total, window);
      if (d < min) min = d;
      if (d > max) max = d;
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeGreaterThan(meanMs * 3);
  });

  test("long-run mean approaches windowMinutes / total within 10%", () => {
    const total = 20;
    const window = 60;
    const meanMs = (window / total) * 60_000;
    const N = 20_000;
    let sum = 0;
    for (let i = 0; i < N; i += 1) sum += computeBurstDelayMs(total, window);
    const empirical = sum / N;
    const ratio = empirical / meanMs;
    expect(ratio).toBeGreaterThan(0.9);
    expect(ratio).toBeLessThan(1.1);
  });

  test("distribution is clumpy — far higher variance than a fixed-spacing pacer", () => {
    const total = 10;
    const window = 100;
    const N = 10_000;
    const draws: number[] = [];
    for (let i = 0; i < N; i += 1) draws.push(computeBurstDelayMs(total, window));
    const mean = draws.reduce((a, b) => a + b, 0) / N;
    const variance = draws.reduce((a, b) => a + (b - mean) ** 2, 0) / N;
    const cv = Math.sqrt(variance) / mean;
    expect(cv).toBeGreaterThan(0.6);
  });
});
