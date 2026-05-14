import { test, expect, describe, beforeEach, afterEach } from "bun:test";

/** D#9: the initial POST /approval must respect waitMs (no infinite hang). */
describe("D#9 approval-bridge POST timeout", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    process.env.APPROVAL_BRIDGE_URL = "http://127.0.0.1:65000";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("hung POST aborts when waitMs elapses (returns timed_out, not error)", async () => {
    const startedAt = Date.now();
    globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
      // Simulate a server that holds the connection open forever — the
      // promise only resolves/rejects when the caller's signal aborts.
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig) {
          sig.addEventListener(
            "abort",
            () => {
              const err = new Error("aborted");
              (err as Error & { name: string }).name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        }
      });
    }) as unknown as typeof fetch;

    delete require.cache[require.resolve("../approval-bridge")];
    const { requestApproval } = await import("../approval-bridge");
    const result = await requestApproval({
      agent: "test",
      prompt: "test prompt",
      waitMs: 200,
    });
    const elapsed = Date.now() - startedAt;
    expect(result.approved).toBe(false);
    expect(result.status).toBe("timed_out");
    expect(elapsed).toBeLessThan(2_000);
  });

  test("network failure on POST surfaces as error (not timed_out)", async () => {
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    delete require.cache[require.resolve("../approval-bridge")];
    const { requestApproval } = await import("../approval-bridge");
    const result = await requestApproval({ agent: "x", prompt: "y" });
    expect(result.approved).toBe(false);
    expect(result.status).toBe("error");
    expect(result.reason).toMatch(/unreachable/);
  });
});
