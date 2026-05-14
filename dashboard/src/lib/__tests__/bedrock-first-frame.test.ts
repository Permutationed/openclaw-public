import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/** streamBedrock must send `{session}` before the dynamic bedrock import so cold-start latency doesn't delay the first frame. */
describe("streamBedrock first-frame: send({session}) lands before dynamic import", () => {
  const SRC = readFileSync(
    new URL("../../app/api/chat/route.ts", import.meta.url),
    "utf8",
  );

  function streamBedrockSlice(): string {
    const startIdx = SRC.indexOf("async function streamBedrock");
    if (startIdx < 0) return "";
    // Slice 12000 chars; streamBedrock grew (cost-cap wiring + Bedrock
    // throttle/backoff loop) so the trailing finally block now sits past
    // the previous 8000-char window. Still well short of the next streamQwen-
    // shaped function below. Strip comments so docstrings that mention
    // `await import("@/lib/bedrock")` for context don't trip ordering checks.
    return SRC.slice(startIdx, startIdx + 12000)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  }

  test("source: in streamBedrock, send({session}) appears BEFORE await import('@/lib/bedrock')", () => {
    const fnSrc = streamBedrockSlice();
    expect(fnSrc.length).toBeGreaterThan(0);
    const sessionSendIdx = fnSrc.indexOf("send({ session: input.sessionId })");
    const importIdx = fnSrc.indexOf('await import("@/lib/bedrock")');
    expect(sessionSendIdx).toBeGreaterThan(0);
    expect(importIdx).toBeGreaterThan(0);
    expect(sessionSendIdx).toBeLessThan(importIdx);
  });

  test("source: import + remaining sends still live inside the same try/finally", () => {
    const fnSrc = streamBedrockSlice();
    // Find the `try {` that follows the session send (the first try after it).
    const sessionSendIdx = fnSrc.indexOf("send({ session: input.sessionId })");
    const tryAfterSession = fnSrc.indexOf("try {", sessionSendIdx);
    const importIdx = fnSrc.indexOf('await import("@/lib/bedrock")');
    const finallyAfterTry = fnSrc.indexOf("finally {", tryAfterSession);
    expect(tryAfterSession).toBeGreaterThan(sessionSendIdx);
    expect(importIdx).toBeGreaterThan(tryAfterSession);
    expect(finallyAfterTry).toBeGreaterThan(importIdx);
  });

  test("source: streamBedrock and streamQwen now agree on first-frame ordering", () => {
    // streamQwen sends {session} BEFORE awaiting the OpenAI client init.
    // Confirm the same temporal contract is in place there.
    const qwenIdx = SRC.indexOf("async function streamQwen");
    expect(qwenIdx).toBeGreaterThan(0);
    const qwenSrc = SRC.slice(qwenIdx, qwenIdx + 6000);
    const qwenSession = qwenSrc.indexOf("send({ session: input.sessionId })");
    const qwenAwait = qwenSrc.indexOf("await client.chat.completions.create");
    if (qwenSession > 0 && qwenAwait > 0) {
      expect(qwenSession).toBeLessThan(qwenAwait);
    }
  });
});
