import { NextResponse } from "next/server";
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { env, getLambdaApiKey } from "@/lib/env";
import { ensureBooted } from "@/server/boot";
import { loadVoice, selectExamples, formatExamplesForPrompt } from "@/lib/x/voice";
import { loadRules, formatRulesForPrompt } from "@/lib/x/rules";
import { withRouteAuth } from "@/lib/route-auth";
import { atomicWriteJson } from "@/lib/file-lock";
import { rateLimitTake, rateLimitResponse, principalKeyFromRequest } from "@/lib/rate-limit";
import { boundedJsonBody } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID = new Set(["x", "linkedin", "email", "telegram"]);

const SYS = `You are a concise copywriter helping to draft outbound messages. Always reply with strict JSON of shape {"subject"?:"...","body":"..."} — no markdown, no preamble, no trailing prose. Keep messages friendly, direct, and free of cliché openers like "I hope this finds you well".`;

async function buildSystemForChannel(channel: string, prompt: string): Promise<string> {
  if (channel !== "x") return SYS;
  const [voice, rules] = await Promise.all([loadVoice(), loadRules()]);
  if (voice.length === 0 && rules.banned_phrases.length === 0 && rules.required_disclaimers.length === 0) {
    return SYS;
  }
  const examples = selectExamples(voice, prompt, 5);
  const sections = [SYS, formatRulesForPrompt(rules)];
  if (examples.length > 0) {
    sections.push(
      "Match the voice of these example tweets — same sentence shapes, vocabulary, register:\n" +
        formatExamplesForPrompt(examples),
    );
  }
  return sections.join("\n\n");
}

interface PartialBody {
  helper?: string;
  prompt?: string;
}

async function storeEmailDraft(input: {
  helper?: string;
  prompt: string;
  draft: { subject?: string; body?: string };
}): Promise<void> {
  const createdAt = new Date().toISOString();
  const file = join(env.RUNS_DIR, "email-drafts", `${createdAt}-${randomUUID()}.json`);
  await atomicWriteJson(file, {
    channel: "email",
    createdAt,
    helper: input.helper,
    prompt: input.prompt,
    draft: input.draft,
  });
}

export const POST = withRouteAuth(async (
  req: Request,
  ctx: { params: Promise<{ channel: string }> },
) => {
  await ensureBooted();
  const params = await ctx.params;
  const channel = String(params.channel || "").toLowerCase();
  if (!VALID.has(channel))
    return NextResponse.json({ error: "unknown channel" }, { status: 404 });

  // A#12: per-caller rate limit before reaching the Lambda/OpenAI client,
  // matches the budget guard in `/api/chat`. Keyed off the bearer/cookie so
  // a runaway tab/loop can't drain LLM credit. 10 drafts / minute / channel
  // is generous for human use and trips quickly on tight loops.
  // BUG_AUDIT #064: hash the principal so the raw bearer/cookie is not
  // persisted in the in-process bucket map.
  const rlKey = `draft:${channel}:` + principalKeyFromRequest(req);
  const rl = rateLimitTake(rlKey, { limit: 10, windowMs: 60_000 });
  if (!rl.ok) return rateLimitResponse(rl.retryAfterSec);

  // BUG_AUDIT #065: cap the inbound body. Prompts above ~64KB are not
  // a real human-authored use case (the Lambda model's max_tokens is
  // 800 in completion); a giant body just wastes Lambda spend before
  // the model gets to truncate.
  const MAX_DRAFT_BODY = 64 * 1024;
  const MAX_PROMPT_CHARS = 16_000;
  const parsed = await boundedJsonBody<PartialBody>(
    req,
    MAX_DRAFT_BODY,
    (x): x is PartialBody => !!x && typeof x === "object" && !Array.isArray(x),
  );
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  }
  const body = parsed.body;
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) return NextResponse.json({ error: "prompt required" }, { status: 400 });
  if (prompt.length > MAX_PROMPT_CHARS) {
    return NextResponse.json(
      { error: `prompt too long (max ${MAX_PROMPT_CHARS} chars)` },
      { status: 413 },
    );
  }

  // Pre-check key+baseURL so the operator gets an actionable 503 rather than an opaque downstream throw.
  const apiKey = getLambdaApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "LLM unconfigured: set LAMBDA_API_KEY (env or macOS keychain)" },
      { status: 503 },
    );
  }
  if (!env.LAMBDA_BASE_URL) {
    return NextResponse.json(
      { error: "LLM unconfigured: set LAMBDA_BASE_URL (env)" },
      { status: 503 },
    );
  }

  try {
    const client = new OpenAI({
      apiKey,
      baseURL: env.LAMBDA_BASE_URL,
    });
    const sys = await buildSystemForChannel(channel, prompt);
    // BUG_AUDIT #053 — wrap the upstream LLM call with a 30s timeout.
    // Without this, a hung Lambda/OpenAI endpoint pinned the draft route
    // indefinitely (no AbortController, no client-side deadline). On
    // TimeoutError/AbortError the catch below maps to 504 (gateway
    // timeout) rather than the generic 500 used for other failures.
    const completion = await client.chat.completions.create(
      {
        model: env.LAMBDA_MODEL,
        messages: [
          { role: "system", content: sys },
          { role: "user", content: prompt },
        ],
        temperature: 0.7,
        max_tokens: 800,
      },
      { signal: AbortSignal.timeout(30_000) },
    );
    const text = completion.choices[0]?.message?.content?.trim() ?? "";
    const parsed = tryParseJson(text);
    if (parsed) {
      if (channel === "email") await storeEmailDraft({ helper: body.helper, prompt, draft: parsed });
      return NextResponse.json(parsed);
    }
    // fallback: stuff the whole text into body
    const fallback = { body: stripCodeFence(text) };
    if (channel === "email") await storeEmailDraft({ helper: body.helper, prompt, draft: fallback });
    return NextResponse.json(fallback);
  } catch (err) {
    // BUG_AUDIT #053 — classify upstream timeouts as 504 (gateway
    // timeout) so the caller can distinguish "the LLM hung up" from
    // "we threw inside the route". AbortSignal.timeout() rejects with
    // TimeoutError; manual abort yields AbortError. Treat both alike.
    const name = (err as Error).name;
    if (name === "TimeoutError" || name === "AbortError") {
      console.warn("[draft] upstream timeout after 30s");
      return NextResponse.json(
        { error: "upstream timeout" },
        { status: 504 },
      );
    }
    // Log the raw error server-side; return a generic message to the
    // client. Raw OpenAI/Lambda errors include the LAMBDA_BASE_URL host
    // and infra IPs, which we don't want to expose to drive-by callers.
    console.warn("[draft] generation failed:", (err as Error).message);
    return NextResponse.json(
      { error: "draft generation failed" },
      { status: 500 },
    );
  }
});

function stripCodeFence(s: string): string {
  return s
    .replace(/^```(?:json|md|markdown)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
}

function tryParseJson(text: string): { subject?: string; body?: string } | null {
  const cleaned = stripCodeFence(text);
  try {
    const obj = JSON.parse(cleaned) as { subject?: string; body?: string };
    if (obj && typeof obj === "object" && (typeof obj.body === "string" || typeof obj.subject === "string")) {
      return obj;
    }
  } catch {
    /* fall through to regex */
  }
  // try to find a {...} block embedded in markdown/prose
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]) as { subject?: string; body?: string };
      if (obj && typeof obj === "object") return obj;
    } catch {
      /* swallow */
    }
  }
  return null;
}
