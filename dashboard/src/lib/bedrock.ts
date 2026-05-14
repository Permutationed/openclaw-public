import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type {
  Message,
  MessageParam,
  ContentBlock,
  ContentBlockParam,
  Tool,
  ToolUseBlock,
} from "@anthropic-ai/sdk/resources/messages";
import { hydrateEnvFromKeychain, readKeychainDirect } from "@/lib/secrets";
import { env } from "@/lib/env";
import { parseFiniteInt } from "@/lib/safe-num";

const DEFAULT_MODEL =
  process.env.BEDROCK_MODEL_ID ?? env.BEDROCK_INFERENCE_PROFILE_ID;
const MAX_TOKENS = parseFiniteInt(process.env.BEDROCK_MAX_TOKENS, 4096, {
  min: 1,
  max: 200_000,
});

interface CachedClient {
  client: AnthropicBedrock;
  /**
   * D#4: snapshot all four credential fields to detect rotation. The
   * previous version only tracked accessKey and sessionToken, so a
   * secret-key or region rotation silently kept serving stale clients.
   */
  accessKeySnapshot: string | undefined;
  secretKeySnapshot: string | undefined;
  sessionTokenSnapshot: string | undefined;
  regionSnapshot: string | undefined;
}

let cached: CachedClient | null = null;

export function bedrockClient(): AnthropicBedrock {
  // Best-effort env hydration for first-boot setups where keychain is
  // canonical and env is empty. After this, we reconcile each field
  // directly from keychain so a rotated keychain entry actually
  // overrides a stale env that the one-shot hydrator would have skipped.
  hydrateEnvFromKeychain();
  // D#4: reconcile keychain → env for ALL FOUR credential fields.
  // hydrateEnvFromKeychain only writes to env when env is empty, so a
  // rotated keychain after first boot is invisible to it. Read each
  // field directly and overwrite env when the keychain value differs,
  // so rotation actually takes effect on the next bedrockClient() call.
  for (const field of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
  ] as const) {
    const fromKeychain = readKeychainDirect(field);
    if (fromKeychain && fromKeychain.length > 0 && process.env[field] !== fromKeychain) {
      process.env[field] = fromKeychain;
    }
  }
  const awsAccessKey = process.env.AWS_ACCESS_KEY_ID;
  const awsSecretKey = process.env.AWS_SECRET_ACCESS_KEY;
  const awsRegion = process.env.AWS_REGION ?? "us-west-2";
  const awsSessionToken = process.env.AWS_SESSION_TOKEN || undefined;
  if (!awsAccessKey || !awsSecretKey) {
    throw new Error(
      "Bedrock credentials missing — Keychain entries AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY required (service openclaw-dashboard).",
    );
  }
  // D#4: cache hit requires ALL four snapshots to match. Any single
  // rotated field invalidates the cached client.
  if (
    cached &&
    cached.accessKeySnapshot === awsAccessKey &&
    cached.secretKeySnapshot === awsSecretKey &&
    cached.sessionTokenSnapshot === awsSessionToken &&
    cached.regionSnapshot === awsRegion
  ) {
    return cached.client;
  }
  cached = {
    client: new AnthropicBedrock({
      awsAccessKey,
      awsSecretKey,
      awsRegion,
      // SDK accepts awsSessionToken when present; ignored otherwise.
      ...(awsSessionToken ? { awsSessionToken } : {}),
    }),
    accessKeySnapshot: awsAccessKey,
    secretKeySnapshot: awsSecretKey,
    sessionTokenSnapshot: awsSessionToken,
    regionSnapshot: awsRegion,
  };
  return cached.client;
}

/**
 * Convert dashboard's OpenAI-style tool definitions into Anthropic Messages
 * tool format. The two formats agree on JSON Schema for parameters; only the
 * envelope differs.
 */
type FnTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

function isFnTool(t: unknown): t is FnTool {
  const x = t as { type?: string; function?: { name?: string } };
  return x?.type === "function" && !!x.function && typeof x.function.name === "string";
}

export function toAnthropicTools(
  tools: import("openai/resources/chat/completions").ChatCompletionTool[],
): Tool[] {
  return tools.filter(isFnTool).map<Tool>((t) => {
    const fn = t.function;
    const params = (fn.parameters as Record<string, unknown> | undefined) ?? {
      type: "object",
      properties: {},
    };
    return {
      name: fn.name,
      description: fn.description ?? "",
      input_schema: params as Tool["input_schema"],
    };
  });
}

export interface BedrockTurnInput {
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  userMessage: string;
  tools: Tool[];
}

/**
 * Internal conversation state for the agentic loop. We keep messages in
 * Anthropic's MessageParam format throughout; tool results are appended as
 * `user` messages with `tool_result` blocks per the Messages spec.
 */
function buildInitialMessages(input: BedrockTurnInput): MessageParam[] {
  const out: MessageParam[] = input.history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map<MessageParam>((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    }));
  out.push({ role: "user", content: input.userMessage });
  return out;
}

export interface BedrockToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  rawArgs: string;
  /**
   * BUG_AUDIT #050 — true when the model returned a tool_use whose `input`
   * was not a non-array object (e.g. a string, number, or array). The
   * downstream caller still gets a normalized empty-`args` and the original
   * `rawArgs` for diagnostics, but it can choose to surface a clearer
   * `isError: true` tool_result instead of letting the dispatcher fail
   * cryptically.
   */
  inputMalformed?: boolean;
}

/**
 * Normalize the `input` field of a Bedrock tool_use block. Anthropic's API
 * declares `input` as `unknown`; in practice models almost always emit a
 * plain object, but a hallucinated string/number/array slips through and
 * gets passed verbatim to executeTool, which then crashes with a generic
 * `args.foo is not a function`. We coerce non-object inputs to `{}` and
 * tag the call so callers can surface the failure deliberately.
 *
 * Exported for tests.
 */
export function buildBedrockToolCall(
  id: string,
  name: string,
  input: unknown,
): BedrockToolCall {
  const ok =
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input);
  if (ok) {
    return {
      id,
      name,
      args: input as Record<string, unknown>,
      rawArgs: JSON.stringify(input ?? {}),
    };
  }
  return {
    id,
    name,
    args: {},
    rawArgs: JSON.stringify(input ?? null),
    inputMalformed: true,
  };
}

export interface BedrockTurnResult {
  /** Tool-use blocks emitted by the assistant this turn (may be empty). */
  toolCalls: BedrockToolCall[];
  /** Plain text from this turn (final answer when toolCalls is empty). */
  text: string;
  /** The raw assistant message we pushed onto messages, for caller's records. */
  assistantBlocks: ContentBlock[];
  /** Token counts for billing visibility. */
  usage?: { input_tokens: number; output_tokens: number };
}

/**
 * Run a single Bedrock Messages turn. Caller drives the agentic loop:
 * inspect toolCalls, run them, append tool_result user message, call again.
 */
export async function bedrockTurn(
  messages: MessageParam[],
  systemPrompt: string,
  tools: Tool[],
  signal?: AbortSignal,
): Promise<{ message: Message; result: BedrockTurnResult }> {
  if (signal?.aborted) {
    const e = new Error("aborted");
    (e as Error & { name: string }).name = "AbortError";
    throw e;
  }
  const client = bedrockClient();
  // Bounded exponential backoff for AWS throttling and transient 5xx.
  // Stops on success, abort, or after 4 attempts. Honors the AbortSignal
  // between sleeps so a closed tab cancels the retry loop too.
  const MAX_ATTEMPTS = 4;
  const BASE_DELAY_MS = 800;
  let lastErr: Error | null = null;
  let message: Message | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) {
      const e = new Error("aborted");
      (e as Error & { name: string }).name = "AbortError";
      throw e;
    }
    try {
      message = await client.messages.create(
        {
          model: DEFAULT_MODEL,
          max_tokens: MAX_TOKENS,
          system: systemPrompt,
          tools,
          messages,
        },
        signal ? { signal } : undefined,
      );
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err as Error;
      const errName = (err as Error & { name?: string }).name ?? "";
      const errMsg = (err as Error).message ?? "";
      // Don't retry abort-class errors; bubble immediately.
      if (errName === "AbortError" || errMsg.includes("aborted")) throw err;
      // Retry on Throttling, ServiceUnavailable, and generic 5xx.
      const retryable =
        /throttl/i.test(errMsg) ||
        /serviceunavailable/i.test(errMsg) ||
        /\b5\d\d\b/.test(errMsg);
      if (!retryable || attempt === MAX_ATTEMPTS - 1) throw err;
      const delay = BASE_DELAY_MS * 2 ** attempt + Math.floor(Math.random() * 250);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delay);
        if (signal) {
          const onAbort = () => {
            clearTimeout(t);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }
  if (!message) throw lastErr ?? new Error("bedrockTurn: no message and no error");

  const toolCalls: BedrockToolCall[] = [];
  let text = "";
  for (const block of message.content) {
    if (block.type === "text") {
      text += block.text;
    } else if (block.type === "tool_use") {
      const toolUse = block as ToolUseBlock;
      toolCalls.push(buildBedrockToolCall(toolUse.id, toolUse.name, toolUse.input));
    }
  }

  return {
    message,
    result: {
      toolCalls,
      text,
      assistantBlocks: message.content,
      usage: message.usage
        ? {
            input_tokens: message.usage.input_tokens,
            output_tokens: message.usage.output_tokens,
          }
        : undefined,
    },
  };
}

/**
 * Push the assistant's response (text + tool_use blocks) back onto the
 * conversation, then append a user message containing the tool_result blocks
 * for every tool the caller executed. Mirrors how the OpenAI path appends
 * a tool-call assistant turn followed by tool messages.
 */
export function appendAssistantAndToolResults(
  messages: MessageParam[],
  assistantBlocks: ContentBlock[],
  toolResults: Array<{ id: string; content: string; isError?: boolean }>,
): void {
  messages.push({ role: "assistant", content: assistantBlocks as ContentBlockParam[] });
  if (toolResults.length === 0) return;
  const blocks: ContentBlockParam[] = toolResults.map((tr) => ({
    type: "tool_result",
    tool_use_id: tr.id,
    content: tr.content,
    is_error: tr.isError ?? false,
  }));
  messages.push({ role: "user", content: blocks });
}

/**
 * Append a system-level note (like a watchdog injection) into the message
 * list. Anthropic doesn't have a `system` role inside messages, so we
 * encode it as a user message with a clearly marked prefix.
 */
export function appendSystemNote(messages: MessageParam[], note: string): void {
  messages.push({
    role: "user",
    content: `[system-note]\n${note}`,
  });
}

export { buildInitialMessages };
