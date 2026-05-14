import { describe, expect, test } from "bun:test";
import { reconcileXQueue } from "../state";

describe("reconcileXQueue", () => {
  test("removes queued attempts already represented in sent.jsonl", () => {
    const queued = {
      id: "q1",
      kind: "post",
      body: "openclaw is awesome",
      status: "queued",
      createdAt: "2026-05-02T01:00:00.000Z",
    };
    const sent = {
      id: "s1",
      kind: "post",
      body: "openclaw is awesome",
      status: "sent",
      createdAt: "2026-05-02T01:00:00.000Z",
      sentAt: "2026-05-02T01:05:00.000Z",
    };

    const result = reconcileXQueue([queued], [sent]);

    expect(result.queue).toHaveLength(0);
    expect(result.superseded).toEqual([queued]);
  });

  test("keeps failed attempts out of the active queue", () => {
    const pending = {
      id: "q1",
      kind: "post",
      body: "still pending",
      status: "queued",
      createdAt: "2026-05-02T01:00:00.000Z",
    };
    const failed = {
      id: "q2",
      kind: "post",
      body: "not queued anymore",
      status: "error",
      createdAt: "2026-05-02T01:01:00.000Z",
    };

    const result = reconcileXQueue([pending, failed], []);

    expect(result.queue).toEqual([pending]);
    expect(result.failed).toEqual([failed]);
  });
});
