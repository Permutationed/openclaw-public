import { afterEach, describe, expect, test, vi } from "vitest";
import { callPerplexity } from "../perplexity";

describe("callPerplexity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("uses Perplexity's current json_schema response_format shape", async () => {
    let body: Record<string, unknown> | null = null;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({
        id: "chatcmpl_test",
        model: "sonar-pro",
        choices: [{ message: { role: "assistant", content: "{\"ok\":true}" } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, num_search_queries: 1 },
        citations: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    await callPerplexity<{ ok: boolean }>({
      apiKey: "pplx_test",
      model: "sonar-pro",
      messages: { system: "Return JSON.", user: "Return ok." },
    });

    expect((body as Record<string, unknown> | null)?.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        schema: {
          type: "object",
          additionalProperties: true,
        },
      },
    });
  });
});
