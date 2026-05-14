import OpenAI from "openai";
import { env } from "@/lib/env";

const REVIEW_SYS = `You are a fast, terse code reviewer. Review the diff and respond with at most 6 bullet points covering: SQL/injection safety, trust-boundary violations, conditional side effects, missing tests, and any obviously broken logic. If the diff looks fine, say "LGTM" plus one line of why. No markdown headers, no preamble.`;

export async function reviewDiff(diff: string): Promise<string> {
  const trimmed = diff.length > 60_000 ? diff.slice(0, 60_000) + "\n…(truncated)" : diff;
  try {
    const client = new OpenAI({
      apiKey: env.LAMBDA_API_KEY,
      baseURL: env.LAMBDA_BASE_URL,
    });
    const completion = await client.chat.completions.create({
      model: env.LAMBDA_MODEL,
      messages: [
        { role: "system", content: REVIEW_SYS },
        { role: "user", content: trimmed },
      ],
      temperature: 0.2,
      max_tokens: 600,
    });
    const text = completion.choices[0]?.message?.content?.trim() ?? "";
    return text || "(reviewer returned empty)";
  } catch (err) {
    return `(reviewer error: ${(err as Error).message})`;
  }
}
