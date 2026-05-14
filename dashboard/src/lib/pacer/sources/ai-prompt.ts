import { createHash } from "node:crypto";
import { qwenInvoke } from "@/lib/llm/qwen-chat";
import { env } from "@/lib/env";
import { enqueueIfNew } from "@/lib/pacer/queue";
import { patchPacer, readPacer, type ChannelKey } from "@/lib/pacer/settings";
import { withTimeout } from "@/lib/with-timeout";

export interface GenerateResult {
  generated: number;
  enqueued: number;
  refreshedAt: string;
}

interface Candidate {
  recipient: string;
  body: string;
  subject?: string;
}

// Routed to Lambda Qwen 2026-05-07 — outbound batch generation is the
// canonical "could run at 2am" surface; high-touch personalization
// happens elsewhere via the manual draft maker.
const DEFAULT_MODEL = process.env.PACER_AI_MODEL ?? env.LAMBDA_MODEL;

const SYSTEM_BY_CHANNEL: Record<ChannelKey, string> = {
  email:
    "You generate prospect outbound emails. Output ONLY a JSON array of {recipient, subject, body}. recipient = email address. Each body is one short paragraph. No preamble, no markdown.",
  linkedin:
    "You generate LinkedIn outbound DMs. Output ONLY a JSON array of {recipient, body}. recipient = profile URL like https://www.linkedin.com/in/.... body is one short DM. No preamble, no markdown.",
  x:
    "You generate X (Twitter) outbound DMs. Output ONLY a JSON array of {recipient, body}. recipient = @handle. body is one short DM under 280 chars. No preamble, no markdown.",
};

/**
 * Run the saved AI prompt against Bedrock and enqueue the parsed candidates.
 * Persists the lastRefreshAt back into pacer.json on success.
 */
export async function generateFromPrompt(
  channel: ChannelKey,
  opts: { batchSize?: number } = {},
): Promise<GenerateResult> {
  const cfg = readPacer(channel);
  if (cfg.source.kind !== "ai-prompt") {
    return { generated: 0, enqueued: 0, refreshedAt: new Date().toISOString() };
  }
  const userPrompt = cfg.source.prompt.trim();
  if (!userPrompt) {
    return { generated: 0, enqueued: 0, refreshedAt: new Date().toISOString() };
  }
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 10, 50));

  // qwenInvoke has its own 60s timeout but the worker loop also wraps
  // the call in withTimeout so a stalled vLLM doesn't leave stopWorker()
  // waiting forever.
  // D#12: thread an AbortController through withTimeout AND the SDK call
  // so a timeout actually cancels the outbound HTTP request — otherwise
  // the wrapper rejects while the underlying call keeps running, burning
  // tokens and holding sockets open.
  const controller = new AbortController();
  const reply = await withTimeout(
    qwenInvoke({
      modelId: DEFAULT_MODEL,
      maxTokens: 4096,
      system: SYSTEM_BY_CHANNEL[channel],
      prompt: `Generate up to ${batchSize} outbound candidates for this prompt:\n\n${userPrompt}`,
      signal: controller.signal,
    }),
    60_000,
    "ai-prompt qwen generate",
    { controller },
  );
  const text = reply.text.trim();
  const candidates = parseCandidates(text);

  let enqueued = 0;
  for (const c of candidates) {
    if (!c.recipient || !c.body) continue;
    const sourceRef = `ai:${hash(userPrompt)}:${c.recipient.toLowerCase()}`;
    const item = await enqueueIfNew(channel, {
      recipient: c.recipient,
      subject: c.subject,
      body: c.body,
      sourceRef,
    });
    if (item) enqueued += 1;
  }

  const refreshedAt = new Date().toISOString();
  await patchPacer(channel, {
    source: {
      kind: "ai-prompt",
      prompt: userPrompt,
      refresh: cfg.source.refresh,
      lastRefreshAt: refreshedAt,
    },
  });
  return { generated: candidates.length, enqueued, refreshedAt };
}

function parseCandidates(text: string): Candidate[] {
  // Tolerant: accept either a raw JSON array or a fenced code block.
  let payload = text;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) payload = fenced[1];
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((row) => row as Partial<Candidate>)
      .filter((row): row is Candidate => typeof row.recipient === "string" && typeof row.body === "string")
      .map((row) => ({
        recipient: row.recipient.trim(),
        body: row.body.trim(),
        subject: row.subject ? String(row.subject).trim() : undefined,
      }));
  } catch {
    return [];
  }
}

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}
