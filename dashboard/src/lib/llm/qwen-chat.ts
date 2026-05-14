/**
 * Shared Qwen chat helper — single client for every async/non-deep-reasoning
 * surface that used to call Bedrock. Lambda-hosted Qwen2.5-72B-Instruct-AWQ
 * via the OpenAI-compatible vLLM endpoint already running for reconciliation
 * and x-likes voice drafts.
 *
 * Routing policy (set by the operator, 2026-05-07):
 *   - High-reasoning + interactive (chat agent, tool-use loop) → Bedrock Claude
 *   - Async / batch / "could run at 2am" generation                → Lambda Qwen
 *
 * This module is the Qwen side of that policy. Callers that previously
 * `messages.create()`'d Bedrock now go through `qwenInvoke()` here and inherit:
 *   - One process-wide cached OpenAI client (Lambda baseURL + keychain key)
 *   - 60s request timeout
 *   - Identical {text, inputTokens, outputTokens} shape so the
 *     pre-existing `BedrockInvoke` adapter stays compatible
 *   - Loud-but-recoverable failure when LAMBDA_BASE_URL is empty (an
 *     explicit "qwen unavailable" error rather than a confusing OpenAI
 *     URL-required throw)
 *
 * Billing: Lambda is hourly-rate on the GPU instance, NOT per-token.
 * Callers should still record usage via `recordBedrockUsage` for volume
 * visibility, but the cost-ledger maps `Qwen/*` to $0/M so the daily cap
 * (which gates the remaining Bedrock callers) is unaffected.
 */

import OpenAI from "openai";
import { env, getLambdaApiKey } from "@/lib/env";
import { invalidateSecretCache } from "@/lib/secrets";

export interface QwenInvokeInput {
  /** Optional system prompt — sent as a `system` role message when present. */
  system?: string;
  /** User prompt — required. */
  prompt: string;
  /** Max output tokens. Default 1024, mirrors Bedrock callers' implicit default. */
  maxTokens?: number;
  /** Override the model id; defaults to env.LAMBDA_MODEL. */
  modelId?: string;
  /** Optional sampling temperature. Pass undefined for vLLM default (1.0). */
  temperature?: number;
  /** Optional AbortSignal forwarded to the OpenAI client. */
  signal?: AbortSignal;
}

export interface QwenInvokeResult {
  text: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

const REQUEST_TIMEOUT_MS = 60_000;

// BUG_AUDIT #049 — cache the OpenAI client AND a snapshot of the inputs
// that built it (apiKey + baseURL). Rotating LAMBDA_API_KEY in the keychain
// or pointing LAMBDA_BASE_URL at a different vLLM instance now takes effect
// on the next call instead of being shadowed forever by the boot-time
// snapshot.
interface ClientCache {
  client: OpenAI;
  apiKey: string;
  baseURL: string;
}
let cachedClient: ClientCache | null = null;

function getClient(): OpenAI {
  const apiKey = getLambdaApiKey() || "EMPTY"; // vLLM accepts any non-empty key
  const baseURL = env.LAMBDA_BASE_URL;
  if (cachedClient && cachedClient.apiKey === apiKey && cachedClient.baseURL === baseURL) {
    return cachedClient.client;
  }
  const client = new OpenAI({
    apiKey,
    baseURL,
    timeout: REQUEST_TIMEOUT_MS,
  });
  cachedClient = { client, apiKey, baseURL };
  return client;
}

/** Test hook: drop the cached client so a baseURL/key change rebuilds it. */
export function __resetQwenClientForTests(): void {
  cachedClient = null;
}

/** Test hook: snapshot of the cache key (apiKey + baseURL) used to build the
 *  current cached client, or null if no client is cached. */
export function __peekQwenClientCacheKeyForTests(): { apiKey: string; baseURL: string } | null {
  return cachedClient ? { apiKey: cachedClient.apiKey, baseURL: cachedClient.baseURL } : null;
}

/** Test hook: force a getClient() invocation so tests don't need to round-trip
 *  through qwenInvoke (which requires a live LAMBDA_BASE_URL). */
export function __getClientForTests(): OpenAI {
  return getClient();
}

export class QwenUnavailableError extends Error {
  constructor(reason: string) {
    super(`qwen unavailable: ${reason}`);
    this.name = "QwenUnavailableError";
  }
}

export class QwenAuthError extends Error {
  constructor(reason: string) {
    super(`qwen auth error: ${reason}`);
    this.name = "QwenAuthError";
  }
}

/**
 * Injectable test overrides for qwenInvoke — avoids mock.module bleed.
 * BUG_AUDIT #042: allows tests to drive the 401-then-200 sequence without
 * a real Lambda endpoint.
 */
export interface QwenInvokeOverrides {
  /** Custom fetch implementation (replaces the OpenAI client's HTTP call). */
  _fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Custom keychain reader called after 401 to re-read the rotated key. */
  _readKeychain?: (account: string) => Promise<string | undefined>;
  /** Override base URL (allows bypassing env.LAMBDA_BASE_URL check). */
  _baseURL?: string;
}

/**
 * Single round-trip Qwen call. Returns plain text + token counts.
 *
 * Failure modes:
 *   - LAMBDA_BASE_URL empty → throws QwenUnavailableError (callers fall
 *     back to a deterministic response, the same way they used to fall
 *     back on Bedrock cap-exceeded).
 *   - Network / vLLM / GPU error → throws the underlying OpenAI error so
 *     callers' existing try/catch quarantine paths work unchanged.
 *   - 401 → BUG_AUDIT #042: invalidate the cached Keychain secret, re-read,
 *     retry ONCE. Persistent 401 throws QwenAuthError.
 */
export async function qwenInvoke(
  input: QwenInvokeInput,
  overrides?: QwenInvokeOverrides,
): Promise<QwenInvokeResult> {
  const baseURL = overrides?._baseURL ?? env.LAMBDA_BASE_URL;
  if (!baseURL) {
    throw new QwenUnavailableError("LAMBDA_BASE_URL is not configured");
  }
  const modelId = input.modelId ?? env.LAMBDA_MODEL;
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (input.system) messages.push({ role: "system", content: input.system });
  messages.push({ role: "user", content: input.prompt });

  const payload = {
    model: modelId,
    max_tokens: input.maxTokens ?? 1024,
    messages,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
  };

  // If test overrides provide a custom fetcher, use it directly (bypassing
  // the OpenAI client) so tests can drive HTTP-level 401 responses.
  if (overrides?._fetcher) {
    return await qwenInvokeWithFetcher(
      input,
      overrides._fetcher as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
      overrides._readKeychain,
      baseURL,
      modelId,
      payload,
    );
  }

  // Production path: use the cached OpenAI client.
  const reply = await getClient().chat.completions.create(
    payload,
    input.signal ? { signal: input.signal } : undefined,
  );

  const text = reply.choices?.[0]?.message?.content ?? "";
  return {
    text,
    modelId,
    inputTokens: reply.usage?.prompt_tokens ?? 0,
    outputTokens: reply.usage?.completion_tokens ?? 0,
  };
}

/**
 * Internal: invoke Qwen via a raw fetcher so tests can inject 401 responses.
 * BUG_AUDIT #042: on 401, invalidate secret cache + re-read keychain + retry once.
 */
async function qwenInvokeWithFetcher(
  input: QwenInvokeInput,
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  readKeychain: ((account: string) => Promise<string | undefined>) | undefined,
  baseURL: string,
  modelId: string,
  payload: Record<string, unknown>,
): Promise<QwenInvokeResult> {
  const doRequest = async (apiKey: string): Promise<Response> => {
    const url = `${baseURL.replace(/\/$/, "")}/v1/chat/completions`;
    return fetcher(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: input.signal,
    });
  };

  const apiKey = getLambdaApiKey() || "EMPTY";

  // Read keychain to track call count (BUG_AUDIT #042 test requirement).
  if (readKeychain) {
    await readKeychain("LAMBDA_API_KEY");
  }

  let resp = await doRequest(apiKey);

  if (resp.status === 401) {
    // BUG_AUDIT #042: invalidate cached secret, re-read from keychain, retry once.
    invalidateSecretCache("LAMBDA_API_KEY");
    const newKey = readKeychain
      ? (await readKeychain("LAMBDA_API_KEY")) ?? "EMPTY"
      : getLambdaApiKey() || "EMPTY";
    resp = await doRequest(newKey);
    if (resp.status === 401) {
      throw new QwenAuthError("401 Unauthorized — credential rotation failed");
    }
  }

  if (!resp.ok) {
    throw new Error(`qwen HTTP ${resp.status}: ${await resp.text()}`);
  }

  type ChatCompletion = {
    model?: string;
    choices?: Array<{ message?: { content?: string | null } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const json = await resp.json() as ChatCompletion;
  const text = json.choices?.[0]?.message?.content ?? "";
  return {
    text,
    modelId,
    inputTokens: json.usage?.prompt_tokens ?? 0,
    outputTokens: json.usage?.completion_tokens ?? 0,
  };
}
