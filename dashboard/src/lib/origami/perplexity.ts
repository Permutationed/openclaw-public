// Perplexity REST client. Wraps fetch() against
// https://api.perplexity.ai/chat/completions for sonar-pro and
// sonar-deep-research. Enforces JSON output, normalizes errors so
// retry.ts knows when to back off, and emits a `CostMeasurement` so the
// caller can log to cost_ledger.

import { RetryableError, AbortedError } from "./retry";
import { computePerplexityCost, type PerplexityModel } from "./cost";
import { parsePerplexityJsonOrThrow } from "./validate";
import type { SearchContext } from "./types";

const PPLX_URL = "https://api.perplexity.ai/chat/completions";

interface PerplexityMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface PerplexityUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  num_search_queries?: number;
  reasoning_tokens?: number;
}

interface PerplexityChoice {
  message: { role: string; content: string };
  finish_reason?: string;
}

interface PerplexityResponse {
  id: string;
  model: string;
  choices: PerplexityChoice[];
  usage?: PerplexityUsage;
  citations?: string[];
}

export interface CostMeasurement {
  model: PerplexityModel;
  inputTokens: number;
  outputTokens: number;
  searchQueries: number;
  costUsd: number;
}

export interface PerplexityCallResult<T> {
  data: T;
  raw: string;
  cost: CostMeasurement;
  citations: string[];
}

export interface PerplexityCallOptions {
  apiKey: string;
  model: PerplexityModel;
  messages: { system: string; user: string };
  /** Sonar Deep Research only. Higher → broader search → slower + more expensive. */
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  /** Sonar Pro only. Affects per-request fee + retrieved-context size. */
  searchContext?: SearchContext;
  /** Per-call timeout in ms. Default 120s for Deep Research, 30s for Sonar Pro. */
  timeoutMs?: number;
  /** Abort signal forwarded from the caller (e.g. SSE client disconnect). */
  signal?: AbortSignal;
}

export async function callPerplexity<T = unknown>(
  opts: PerplexityCallOptions,
): Promise<PerplexityCallResult<T>> {
  if (!opts.apiKey) {
    throw new Error("PERPLEXITY_API_KEY missing — cannot call Perplexity");
  }

  const isDeep = opts.model === "sonar-deep-research";
  const timeoutMs = opts.timeoutMs ?? (isDeep ? 120_000 : 30_000);

  const body: Record<string, unknown> = {
    model: opts.model,
    messages: [
      { role: "system", content: opts.messages.system },
      { role: "user", content: opts.messages.user },
    ] satisfies PerplexityMessage[],
    response_format: {
      type: "json_schema",
      json_schema: {
        schema: {
          type: "object",
          additionalProperties: true,
        },
      },
    },
  };
  if (isDeep) {
    body.reasoning_effort = opts.reasoningEffort ?? "high";
  } else {
    body.web_search_options = {
      search_context_size: opts.searchContext ?? "medium",
    };
  }

  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctl.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctl.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(PPLX_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (err) {
    if (ctl.signal.aborted) {
      // A2.1: If the outer caller's signal is aborted, this is a client-side
      // cancellation, not a Perplexity timeout. Throw AbortedError so
      // withRetry short-circuits instead of retrying.
      if (opts.signal?.aborted) {
        throw new AbortedError("caller aborted perplexity request", { reason: opts.signal.reason, cause: err });
      }
      throw new RetryableError(`perplexity timeout after ${timeoutMs}ms`, { cause: err });
    }
    // Network errors are usually transient.
    throw new RetryableError(`perplexity network error: ${String(err)}`, { cause: err });
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      throw new RetryableError(`perplexity ${response.status}: ${text.slice(0, 200)}`, {
        status: response.status,
        retryAfterMs: retryAfter,
      });
    }
    // 4xx other than 429: caller bug, don't retry.
    throw new Error(`perplexity ${response.status}: ${text.slice(0, 200)}`);
  }

  const json = (await response.json()) as PerplexityResponse;
  const content = json.choices?.[0]?.message?.content ?? "";

  // Compute cost eagerly so we can attach it even on parse failures (A2.3).
  const usage = json.usage ?? {};
  const inputTokens = usage.prompt_tokens ?? 0;
  const outputTokens = usage.completion_tokens ?? 0;
  const searches = usage.num_search_queries ?? 0;
  const costUsd = computePerplexityCost({
    model: opts.model,
    inputTokens,
    outputTokens,
    requests: 1,
    searchContext: opts.searchContext ?? (isDeep ? "high" : "medium"),
    searches,
  });
  const costMeasurement: CostMeasurement = {
    model: opts.model,
    inputTokens,
    outputTokens,
    searchQueries: searches,
    costUsd,
  };

  let parsed: T;
  try {
    parsed = parsePerplexityJsonOrThrow<T>(content);
  } catch (err) {
    // Treat invalid JSON as retryable — the model occasionally returns prose.
    // A2.3: Attach cost data so the retry loop can surface spend on failed attempts.
    throw new RetryableError(`perplexity returned non-JSON: ${(err as Error).message}`, { cause: err, costMeasurement });
  }

  return {
    data: parsed,
    raw: content,
    cost: costMeasurement,
    citations: json.citations ?? [],
  };
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  // Or it could be an HTTP-date — best effort.
  const ts = Date.parse(header);
  if (!Number.isNaN(ts)) {
    const ms = ts - Date.now();
    return ms > 0 ? ms : 0;
  }
  return undefined;
}
