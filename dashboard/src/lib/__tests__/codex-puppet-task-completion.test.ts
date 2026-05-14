// BUG_AUDIT #047 — codex-puppet treats any non-zero tool-call exit_code as
// a failed task, not just the synthetic `exit 99` test pattern. The
// previous behavior silently passed real failures through, so puppet
// callers (deploy, build, etc.) declared green on red builds.

import { test, expect, describe } from "bun:test";
import { parseCodexTaskCompletion } from "../codex-puppet";

function jsonl(...events: unknown[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function toolCallOutput(call_id: string, output: string, exit_code: number): unknown {
  return {
    timestamp: "2026-05-10T00:00:00Z",
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id,
      output: JSON.stringify({ output, metadata: { exit_code, duration_seconds: 0.0 } }),
    },
  };
}

function taskComplete(message: string): unknown {
  return {
    timestamp: "2026-05-10T00:00:01Z",
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: message },
  };
}

describe("parseCodexTaskCompletion — BUG_AUDIT #047", () => {
  test("returns null when no task_complete event is present", () => {
    const raw = jsonl(toolCallOutput("c1", "ok", 0));
    expect(parseCodexTaskCompletion(raw)).toBeNull();
  });

  test("complete + no tool failures => failedExitCode null, message captured", () => {
    const raw = jsonl(
      toolCallOutput("c1", "ok", 0),
      toolCallOutput("c2", "ok", 0),
      taskComplete("All done"),
    );
    const r = parseCodexTaskCompletion(raw);
    expect(r).not.toBeNull();
    expect(r!.complete).toBe(true);
    expect(r!.message).toBe("All done");
    expect(r!.failedExitCode).toBeNull();
  });

  test("complete + a tool call exit 1 => failedExitCode = 1 (real failure)", () => {
    const raw = jsonl(
      toolCallOutput("c1", "ok", 0),
      toolCallOutput("c2", "build failed", 1),
      taskComplete("Tried"),
    );
    const r = parseCodexTaskCompletion(raw);
    expect(r).not.toBeNull();
    expect(r!.failedExitCode).toBe(1);
  });

  test("complete + the synthetic exit-99 test still flags failure", () => {
    const raw = jsonl(
      toolCallOutput("c1", "exit 99 fired", 99),
      taskComplete("Test ran"),
    );
    const r = parseCodexTaskCompletion(raw);
    expect(r).not.toBeNull();
    expect(r!.failedExitCode).toBe(99);
  });

  test("first non-zero exit wins; later zeros do not mask earlier failure", () => {
    const raw = jsonl(
      toolCallOutput("c1", "broken", 2),
      toolCallOutput("c2", "ok", 0),
      taskComplete("Cleaned up"),
    );
    const r = parseCodexTaskCompletion(raw);
    expect(r!.failedExitCode).toBe(2);
  });

  test("malformed lines and non-JSON tool outputs are ignored, not crashing", () => {
    const raw =
      "this is not json\n" +
      JSON.stringify({
        type: "response_item",
        payload: { type: "custom_tool_call_output", output: "{not json" },
      }) +
      "\n" +
      JSON.stringify(taskComplete("OK"));
    const r = parseCodexTaskCompletion(raw);
    expect(r).not.toBeNull();
    expect(r!.failedExitCode).toBeNull();
    expect(r!.message).toBe("OK");
  });

  test("non-numeric exit_code is treated as not-failed (defensive)", () => {
    const raw = jsonl(
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          output: JSON.stringify({ output: "x", metadata: { exit_code: "1" } }),
        },
      },
      taskComplete("done"),
    );
    const r = parseCodexTaskCompletion(raw);
    expect(r!.failedExitCode).toBeNull();
  });
});
