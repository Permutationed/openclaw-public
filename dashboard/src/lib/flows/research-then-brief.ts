import OpenAI from "openai";
import { env } from "@/lib/env";
import { spawnGbrain, gbrainPut } from "@/lib/gbrain";
import {
  notify,
  flowSlug,
  type FlowNotify,
  type FlowResult,
  type FlowStep,
} from "@/lib/flows/_base";

export interface ResearchThenBriefArgs {
  query: string;
  saveSlug?: string;
  notify?: FlowNotify;
}

export interface ResearchThenBriefData {
  slug: string;
  pageBytes: number;
  brief: string;
}

const RESEARCH_SYS = `You are a careful research assistant. Given the user's research query, write 6-10 short paragraphs synthesizing what is known. Cite specific claims with bracketed source hints (e.g. "[per docs]") even if you don't have URLs. Distinguish fact from inference. End with a 3-bullet "open questions" section.`;

const BRIEF_SYS = `Distill the research notes into a 4-line summary suitable for chat: 1 sentence headline, 2 lines of detail, 1 line of next steps. No markdown.`;

export async function researchThenBrief(
  args: ResearchThenBriefArgs,
): Promise<FlowResult<ResearchThenBriefData>> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const steps: FlowStep[] = [];
  const slug = args.saveSlug ?? `research/${flowSlug("topic")}`;

  const client = new OpenAI({
    apiKey: env.LAMBDA_API_KEY,
    baseURL: env.LAMBDA_BASE_URL,
  });

  // 1. Get prior gbrain hits (best-effort) to seed the model
  const prior = await spawnGbrain(["query", args.query, "--limit", "5"], {
    timeoutMs: 6_000,
  });
  steps.push({
    label: "gbrain query",
    ok: prior.code === 0,
    ms: 0,
    detail: prior.code === 0 ? "ok" : prior.stderr.slice(0, 100),
  });

  const seed = prior.code === 0 ? prior.stdout : "";
  const userText = `Research query:\n${args.query}\n\nPrior knowledge in gbrain:\n${seed || "(none)"}`;

  let pageBody = "";
  await safe(steps, "LM research", async () => {
    const c = await client.chat.completions.create({
      model: env.LAMBDA_MODEL,
      messages: [
        { role: "system", content: RESEARCH_SYS },
        { role: "user", content: userText },
      ],
      temperature: 0.4,
      max_tokens: 1200,
    });
    pageBody = c.choices[0]?.message?.content?.trim() ?? "";
  });

  let brief = "";
  await safe(steps, "LM brief", async () => {
    if (!pageBody) {
      brief = "(no research output)";
      return;
    }
    const c = await client.chat.completions.create({
      model: env.LAMBDA_MODEL,
      messages: [
        { role: "system", content: BRIEF_SYS },
        { role: "user", content: pageBody },
      ],
      temperature: 0.3,
      max_tokens: 240,
    });
    brief = c.choices[0]?.message?.content?.trim() ?? "";
  });

  await safe(steps, "gbrain put", async () => {
    if (!pageBody) return;
    await gbrainPut({
      slug,
      frontmatter: {
        type: "note",
        title: args.query.slice(0, 80),
        tags: ["research"],
        created: new Date().toISOString(),
      },
      body: `# ${args.query}\n\n${pageBody}`,
    });
  });

  await notify(
    "research_then_brief",
    args.notify,
    brief || `(research saved as ${slug})`,
  );

  // [BUG_AUDIT #117] Compute `ok` from whether REQUIRED steps succeeded.
  // Pre-fix this returned ok:true unconditionally — even when the LM
  // research call returned no body, the brief was empty, and the gbrain
  // put failed. Operators saw a green flow telemetry next to a empty
  // notification with no signal that anything went wrong.
  // Required: LM research must produce SOME body. (gbrain put is best-
  // effort; brief is best-effort because it's derived from research.)
  const lmResearchStep = steps.find((s) => s.label === "LM research");
  const ok = !!pageBody && (lmResearchStep ? lmResearchStep.ok : false);
  const error = ok
    ? undefined
    : `research failed: ${
        !pageBody ? "empty research body" : lmResearchStep?.error ?? "unknown"
      }`;
  return {
    ok,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    steps,
    data: { slug, pageBytes: pageBody.length, brief },
    error,
  };
}

async function safe(
  steps: FlowStep[],
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  const start = Date.now();
  try {
    await fn();
    steps.push({ label, ok: true, ms: Date.now() - start });
  } catch (err) {
    steps.push({
      label,
      ok: false,
      ms: Date.now() - start,
      error: (err as Error).message,
    });
  }
}
