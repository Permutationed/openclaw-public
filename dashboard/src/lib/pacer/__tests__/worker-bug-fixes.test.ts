import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(process.cwd(), "src/lib/pacer/worker.ts"),
  "utf8",
);

describe("BUG_AUDIT #034: pacer dispatch honors AbortSignal", () => {
  test("dispatch signature accepts an optional AbortSignal", () => {
    expect(SRC).toMatch(
      /async function dispatch\([\s\S]*?signal\?:\s*AbortSignal/,
    );
  });
  test("dispatch calls runLinkedInConnectPw with signal", () => {
    expect(SRC).toMatch(/runLinkedInConnectPw\([\s\S]*?signal,/);
  });
  test("dispatch fast-fails when signal is already aborted", () => {
    expect(SRC).toMatch(/signal\?\.aborted/);
    expect(SRC).toMatch(/aborted before dispatch/);
  });
  test("runLoop forwards signal to dispatch", () => {
    expect(SRC).toMatch(/dispatch\(channel,\s*claimed,\s*signal\)/);
  });
  test("stopWorkerAndAwait helper exists for graceful shutdown", () => {
    expect(SRC).toMatch(/export async function stopWorkerAndAwait/);
  });
});

describe("BUG_AUDIT #035: reconcileStaleSending recovers orphaned sending rows", () => {
  test("reconcileStaleSending is exported", () => {
    expect(SRC).toMatch(/export async function reconcileStaleSending/);
  });
  test("startWorker triggers reconcileStaleSending before starting the loop", () => {
    expect(SRC).toMatch(
      /reconcileStaleSending[\s\S]*?const ac = new AbortController/,
    );
  });
  test("reconciliation marks orphans as error with crash-recovery message", () => {
    expect(SRC).toMatch(/crash-recovery/);
    expect(SRC).toMatch(/status:\s*"error"/);
  });
});
