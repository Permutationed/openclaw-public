import { test, expect, mock, describe, beforeEach, afterEach } from "bun:test";
import { askHyper, parseSseJson, HYPER_DEFAULT_URL } from "../hyper-client";
import type { FetchLike } from "../calendar";

const ORIGINAL_KEY = process.env.HYPER_API_KEY;
const ORIGINAL_URL = process.env.HYPER_MCP_URL;

function sseResponse(payload: unknown, init: ResponseInit = {}): Response {
  const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  return new Response(body, {
    status: init.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(init.headers ?? {}) },
  });
}

describe("parseSseJson", () => {
  test("extracts the JSON object after the data: marker", () => {
    const raw =
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"x":1}}\n\n';
    expect(parseSseJson(raw)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { x: 1 },
    });
  });

  test("handles multi-line frames (picks first data line)", () => {
    const raw =
      'event: message\ndata: {"jsonrpc":"2.0","result":{"y":"ok"}}\n\nevent: ping\ndata: {}\n\n';
    expect(parseSseJson(raw)).toEqual({
      jsonrpc: "2.0",
      result: { y: "ok" },
    });
  });

  test("throws on missing data line", () => {
    expect(() => parseSseJson("event: ping\n\n")).toThrow(/data:/);
  });

  test("throws on invalid JSON in data line", () => {
    expect(() => parseSseJson("event: message\ndata: not json\n\n")).toThrow(
      /JSON/i,
    );
  });

  test("accepts plain JSON without SSE framing as a fallback", () => {
    expect(parseSseJson('{"jsonrpc":"2.0","result":{"a":2}}')).toEqual({
      jsonrpc: "2.0",
      result: { a: 2 },
    });
  });

  test("B-9: a leading ping frame does not stick `currentEvent` and skip the message frame", () => {
    // event: ping  → blank-line → default-event message frame.
    // Old parser kept currentEvent="ping" past the blank line because it
    // continued on `!line`, never resetting at the frame boundary.
    const raw =
      'event: ping\ndata: {}\n\ndata: {"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"ok"}]}}\n\n';
    expect(parseSseJson(raw)).toEqual({
      jsonrpc: "2.0",
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });

  test("B-9: concatenates multi-line data within a single frame (per SSE spec)", () => {
    const raw =
      'event: message\ndata: {"jsonrpc":"2.0",\ndata: "result":{"x":1}}\n\n';
    expect(parseSseJson(raw)).toEqual({
      jsonrpc: "2.0",
      result: { x: 1 },
    });
  });
});

describe("askHyper", () => {
  beforeEach(() => {
    process.env.HYPER_API_KEY = "hyper-test-key";
    delete process.env.HYPER_MCP_URL;
  });
  afterEach(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.HYPER_API_KEY;
    else process.env.HYPER_API_KEY = ORIGINAL_KEY;
    if (ORIGINAL_URL === undefined) delete process.env.HYPER_MCP_URL;
    else process.env.HYPER_MCP_URL = ORIGINAL_URL;
  });

  test("posts JSON-RPC tools/call with the given question and parses the SSE result", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init });
      return sseResponse({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "Hyper context goes here" }],
          structuredContent: { result: "Hyper context goes here" },
          isError: false,
        },
      });
    };

    const text = await askHyper("Tell me about Acme", { fetch: fakeFetch });

    expect(text).toBe("Hyper context goes here");
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(HYPER_DEFAULT_URL);
    const headers = calls[0].init?.headers as Record<string, string>;
    // Auth, content-type and accept are mandatory per the MCP spec.
    expect(headers?.authorization ?? headers?.Authorization).toBe(
      "Bearer hyper-test-key",
    );
    const ct = (headers?.["content-type"] ?? headers?.["Content-Type"]) as string;
    expect(ct).toContain("application/json");
    const accept = (headers?.accept ?? headers?.Accept) as string;
    expect(accept).toContain("application/json");
    expect(accept).toContain("text/event-stream");

    // Body shape: tools/call with name=ask, arguments.question=<q>.
    const bodyRaw = calls[0].init?.body as string;
    const body = JSON.parse(bodyRaw) as {
      method: string;
      params: { name: string; arguments: { question: string } };
    };
    expect(body.method).toBe("tools/call");
    expect(body.params.name).toBe("ask");
    expect(body.params.arguments.question).toBe("Tell me about Acme");
  });

  test("falls back to structuredContent.result when content[0].text is missing", async () => {
    const fakeFetch: FetchLike = async () =>
      sseResponse({
        jsonrpc: "2.0",
        id: 1,
        result: {
          structuredContent: { result: "fallback string" },
        },
      });
    const text = await askHyper("q", { fetch: fakeFetch });
    expect(text).toBe("fallback string");
  });

  test("throws when HYPER_API_KEY is unset (caller decides to fall back)", async () => {
    delete process.env.HYPER_API_KEY;
    const fakeFetch = mock(async () => sseResponse({}));
    await expect(askHyper("q", { fetch: fakeFetch as unknown as FetchLike }))
      .rejects.toThrow(/HYPER_API_KEY/);
    expect(fakeFetch).toHaveBeenCalledTimes(0);
  });

  test("throws on non-OK HTTP response (no token leak)", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response("forbidden", { status: 403 });
    await expect(askHyper("q", { fetch: fakeFetch })).rejects.toThrow(
      /HTTP 403/,
    );
  });

  test("throws on JSON-RPC error result", async () => {
    const fakeFetch: FetchLike = async () =>
      sseResponse({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "method not found" },
      });
    await expect(askHyper("q", { fetch: fakeFetch })).rejects.toThrow(
      /method not found/,
    );
  });

  test("respects HYPER_MCP_URL override", async () => {
    process.env.HYPER_MCP_URL = "https://custom.example.com/mcp";
    const calls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      calls.push(String(url));
      return sseResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    };
    await askHyper("q", { fetch: fakeFetch });
    expect(calls[0]).toBe("https://custom.example.com/mcp");
  });

  test("does not echo the API key in any thrown error", async () => {
    const fakeFetch: FetchLike = async () =>
      new Response("upstream blew up", { status: 500 });
    try {
      await askHyper("q", { fetch: fakeFetch });
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as Error).message).not.toContain("hyper-test-key");
    }
  });
});
