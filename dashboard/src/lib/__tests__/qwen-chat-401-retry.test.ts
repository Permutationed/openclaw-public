import { describe, expect, test } from "bun:test";
import { qwenInvoke, type QwenInvokeOverrides } from "@/lib/llm/qwen-chat";

/**
 * BUG_AUDIT #042: On a 401 response from Lambda/Qwen, the cached secret must
 * be invalidated and the key re-read. A second 401 should surface as an auth
 * error. Success on the second attempt must be returned to the caller.
 */
describe("qwenInvoke 401 retry (BUG_AUDIT #042)", () => {
  test("on 401 response, readKeychain is called twice (invalidate + re-read)", async () => {
    const keychainCalls: string[] = [];
    let fetchCount = 0;

    // First fetch: 401; second fetch: 200 with a valid response
    const mockFetcher = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      fetchCount++;
      if (fetchCount === 1) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          model: "qwen",
          choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const mockReadKeychain = async (account: string): Promise<string | undefined> => {
      keychainCalls.push(account);
      return "new-api-key-" + keychainCalls.length;
    };

    const result = await qwenInvoke(
      {
        prompt: "hello",
        modelId: "qwen-test",
      },
      {
        _fetcher: mockFetcher,
        _readKeychain: mockReadKeychain,
        _baseURL: "http://localhost:9999", // non-empty so QwenUnavailableError is not thrown
      },
    );

    expect(result.text).toBe("hello");
    // readKeychain must have been called at least twice (initial + after 401)
    expect(keychainCalls.length).toBeGreaterThanOrEqual(2);
    // Fetch must have been called exactly twice (401 then 200)
    expect(fetchCount).toBe(2);
  });

  test("on persistent 401, surfaces auth error (no infinite loop)", async () => {
    let fetchCount = 0;

    const mockFetcher = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      fetchCount++;
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    };

    const mockReadKeychain = async (_account: string): Promise<string | undefined> => {
      return "rotated-key";
    };

    await expect(
      qwenInvoke(
        { prompt: "hello", modelId: "qwen-test" },
        {
          _fetcher: mockFetcher,
          _readKeychain: mockReadKeychain,
          _baseURL: "http://localhost:9999",
        },
      ),
    ).rejects.toThrow(/401|auth|unauthorized/i);

    // Must not have retried more than once (no infinite loop)
    expect(fetchCount).toBeLessThanOrEqual(2);
  });
});
