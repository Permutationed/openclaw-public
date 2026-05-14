/**
 * Tiny stateless client for Hyper's MCP `ask` tool.
 *
 * Hyper exposes a Streamable-HTTP MCP endpoint at
 * `https://hyperlink.gethyper.space/mcp`. Tool calls are JSON-RPC 2.0
 * `tools/call` POSTs and the server replies with an SSE-framed JSON-RPC
 * response (`event: message\ndata: {...}\n\n`). The transport supports
 * stateless single-shot calls, so we skip the `initialize` handshake and
 * post `tools/call` directly.
 *
 * Used by the DraftMaker pipeline to ground email replies in shared
 * Hyper memory. Throws on missing API key — the caller (draft-maker)
 * catches the throw and falls back to "no Hyper grounding" rather than
 * surfacing the failure to the user.
 *
 * `fetch` is injectable so unit tests can mock without live network.
 */

import type { FetchLike } from "./calendar";

export const HYPER_DEFAULT_URL = "https://hyperlink.gethyper.space/mcp";

export interface AskHyperOpts {
  /** Override fetch for tests. Defaults to globalThis.fetch. */
  fetch?: FetchLike;
  /** Override the MCP endpoint. Defaults to HYPER_MCP_URL env or HYPER_DEFAULT_URL. */
  url?: string;
  /** Request timeout in ms (headers + body combined); default 30s. */
  timeoutMs?: number;
  /**
   * BUG_AUDIT #076: separate body-read deadline. If set, a new AbortController
   * timer is started AFTER headers arrive and the body read must complete within
   * this window. When unset, `timeoutMs` covers the full request including body.
   */
  bodyTimeoutMs?: number;
}

interface JsonRpcResultContent {
  type?: string;
  text?: string;
}

interface JsonRpcResult {
  content?: JsonRpcResultContent[];
  structuredContent?: { result?: unknown };
  isError?: boolean;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string;
  result?: JsonRpcResult;
  error?: { code: number; message: string };
}

/**
 * Pull the JSON object out of an MCP SSE frame.
 *
 * Frames look like:
 *   event: message
 *   data: {"jsonrpc":"2.0", ...}
 *
 * Multiple frames may arrive (server may send a `ping` before the
 * response). We walk the stream by frames — frames are delimited by
 * blank lines per the SSE spec, and the event type defaults back to
 * "message" at each frame boundary. Only `data:` lines under `event:
 * message` (or unset, which is "message") are returned.
 *
 * Falls back to parsing the input directly as JSON for servers that
 * respond with `application/json` instead of the SSE wrapper.
 */
export function parseSseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("empty response from MCP server");

  // Direct JSON fallback — some servers ignore Accept: text/event-stream and
  // return application/json. Try parsing first; if it works, use it.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through to SSE parsing
    }
  }

  // B-9: walk the FULL stream (do NOT trim — preserve blank-line frame
  // delimiters at the front/end). Track event type per frame, reset to
  // "message" at every blank-line boundary, and concatenate `data:`
  // lines within a single frame before parsing. The previous loop
  // skipped blank lines (`if (!line || ...) continue`) which meant an
  // `event: ping` frame followed by a default-event message frame
  // never reset currentEvent — every subsequent data line was filtered
  // out and we returned "missing data: line".
  const lines = raw.split(/\r?\n/);
  let currentEvent = "message";
  let dataBuf: string[] = [];

  const flushFrame = (): unknown | undefined => {
    if (dataBuf.length === 0) return undefined;
    const payload = dataBuf.join("\n");
    dataBuf = [];
    if (currentEvent !== "message") return undefined;
    if (!payload.trim()) return undefined;
    try {
      return JSON.parse(payload);
    } catch (err) {
      throw new Error(
        `MCP SSE frame contained invalid JSON: ${(err as Error).message}`,
      );
    }
  };

  for (const line of lines) {
    if (line === "") {
      // Frame boundary — flush, reset event for the next frame.
      const parsed = flushFrame();
      if (parsed !== undefined) return parsed;
      currentEvent = "message";
      continue;
    }
    if (line.startsWith(":")) continue; // SSE comment
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim() || "message";
      continue;
    }
    if (line.startsWith("data:")) {
      // Per SSE spec: a single leading space after `data:` is consumed.
      const v = line.slice(5);
      dataBuf.push(v.startsWith(" ") ? v.slice(1) : v);
      continue;
    }
    // Other field (id:, retry:) — ignore for our use case.
  }
  // End of input — treat as a final implicit frame boundary.
  const parsed = flushFrame();
  if (parsed !== undefined) return parsed;
  throw new Error("MCP SSE response missing data: line");
}

/**
 * Call Hyper's `ask` tool. Returns the answer text.
 *
 * Throws if `HYPER_API_KEY` is unset, the HTTP call fails, or the JSON-RPC
 * response carries an error. All thrown messages are scrubbed of the API
 * key so they're safe to log.
 */
export async function askHyper(
  question: string,
  opts: AskHyperOpts = {},
): Promise<string> {
  const apiKey = process.env.HYPER_API_KEY;
  if (!apiKey) {
    throw new Error(
      "HYPER_API_KEY is not set; cannot call Hyper MCP. Configure it in the dashboard env to enable grounding.",
    );
  }
  if (typeof question !== "string" || !question.trim()) {
    throw new Error("askHyper: question must be a non-empty string");
  }

  const url = opts.url ?? process.env.HYPER_MCP_URL ?? HYPER_DEFAULT_URL;
  const fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const bodyTimeoutMs = opts.bodyTimeoutMs;

  const reqBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "ask",
      arguments: { question },
    },
  });

  const controller = new AbortController();
  // BUG_AUDIT #076: keep timer alive past headers so a slow-trickling body
  // is also bounded. The timer is only cleared after body read completes
  // (or when using a separate bodyTimeoutMs, the header-phase timer is
  // kept active then replaced by a body-phase timer).
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: reqBody,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    // Don't echo body or auth header.
    const msg = (err as Error).message ?? String(err);
    const isAbort = msg.toLowerCase().includes("abort") || msg.toLowerCase().includes("cancel");
    throw new Error(
      isAbort
        ? `hyper MCP request timed out`
        : `hyper MCP request failed: ${msg}`,
    );
  }
  // BUG_AUDIT #076: do NOT clear the timer here. If bodyTimeoutMs is set,
  // replace with a body-specific timer; otherwise the original timer stays
  // active to enforce a deadline on body reads too.
  let bodyTimer: ReturnType<typeof setTimeout> | null = null;
  if (bodyTimeoutMs !== undefined) {
    clearTimeout(timer);
    bodyTimer = setTimeout(() => controller.abort(), bodyTimeoutMs);
  }

  if (!res.ok) {
    clearTimeout(timer);
    if (bodyTimer !== null) clearTimeout(bodyTimer);
    // Don't echo response body — it may include diagnostic context.
    throw new Error(`hyper MCP request failed: HTTP ${res.status}`);
  }

  // BUG_AUDIT #076: race body read against a deadline promise so that even
  // when the underlying fetch/stream implementation ignores AbortSignal,
  // we still bail out within the timeout window.
  const effectiveBodyMs = bodyTimeoutMs ?? timeoutMs;
  let text: string;
  try {
    text = await Promise.race([
      res.text(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("hyper MCP body read timed out")),
          effectiveBodyMs,
        ),
      ),
    ]);
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    const isAbort =
      msg.toLowerCase().includes("abort") ||
      msg.toLowerCase().includes("cancel") ||
      msg.toLowerCase().includes("terminated") ||
      msg.toLowerCase().includes("timed out");
    throw new Error(
      isAbort
        ? `hyper MCP body read timed out`
        : `hyper MCP response body unreadable: ${msg}`,
    );
  } finally {
    clearTimeout(timer);
    if (bodyTimer !== null) clearTimeout(bodyTimer);
  }

  let parsed: JsonRpcResponse;
  try {
    parsed = parseSseJson(text) as JsonRpcResponse;
  } catch (err) {
    throw new Error(
      `hyper MCP returned malformed payload: ${(err as Error).message}`,
    );
  }

  if (parsed.error) {
    throw new Error(`hyper MCP error: ${parsed.error.message}`);
  }
  const result = parsed.result;
  if (!result) {
    throw new Error("hyper MCP response missing result field");
  }

  // Prefer content[0].text; fall back to structuredContent.result.
  const contentText = Array.isArray(result.content)
    ? (result.content.find(
        (c): c is { type: "text"; text: string } =>
          (!c.type || c.type === "text") && typeof c.text === "string",
      )?.text ?? "")
    : "";
  if (contentText) return contentText;

  const structured = result.structuredContent?.result;
  if (typeof structured === "string" && structured.trim()) return structured;

  throw new Error("hyper MCP response had no text content");
}
