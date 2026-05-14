// Bedrock Sonnet 4.6 batch auditor. The auditor reviews each candidate row
// against its evidence and emits {trust, verdict, redFlags}. Uses Anthropic
// tool-use with `tool_choice` to force a structured response — no more
// "the model returned prose instead of JSON" failure mode.

import type AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import type { Tool } from "@anthropic-ai/sdk/resources/messages";
import { bedrockClient } from "@/lib/bedrock";
import { computeBedrockCost } from "./cost";
import { buildAuditorPrompt, buildFitScoringPrompt, type AuditorRowInput, type FitScoringRowInput } from "./prompts";
import type { AuditVerdict, AuditVerdictKind } from "./types";

const SONNET_MODEL_ID =
  process.env.ORIGAMI_AUDITOR_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";
const HAIKU_MODEL_ID =
  process.env.ORIGAMI_FIT_MODEL_ID ?? "us.anthropic.claude-haiku-4-5";

const AUDIT_TOOL: Tool = {
  name: "submit_audit",
  description: "Submit the audit verdict for the batch. Always call this — never reply with prose.",
  input_schema: {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            trust: { type: "integer", minimum: 0, maximum: 100 },
            verdict: { type: "string", enum: ["verified", "unverified"] },
            redFlags: { type: "array", items: { type: "string" } },
          },
          required: ["id", "trust", "verdict", "redFlags"],
        },
      },
    },
    required: ["results"],
  },
};

const FIT_TOOL: Tool = {
  name: "submit_fit_scores",
  description: "Submit a fit score 0-100 plus a one-sentence reason for each row. Always call this.",
  input_schema: {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            score: { type: "integer", minimum: 0, maximum: 100 },
            reason: { type: "string" },
          },
          required: ["id", "score", "reason"],
        },
      },
    },
    required: ["results"],
  },
};

export interface AuditorClient {
  audit(rows: AuditorRowInput[]): Promise<{
    results: Array<{ id: string } & AuditVerdict>;
    cost: { inputTokens: number; outputTokens: number; costUsd: number; model: string };
  }>;
  scoreFit(icp: string, rows: FitScoringRowInput[]): Promise<{
    results: Array<{ id: string; score: number; reason: string }>;
    cost: { inputTokens: number; outputTokens: number; costUsd: number; model: string };
  }>;
}

interface AuditResultRaw {
  id: string;
  trust: number;
  verdict: AuditVerdictKind;
  redFlags: string[];
}

interface FitResultRaw {
  id: string;
  score: number;
  reason: string;
}

export function createAuditorClient(client?: AnthropicBedrock): AuditorClient {
  const lazy = () => client ?? bedrockClient();

  return {
    async audit(rows) {
      if (rows.length === 0) {
        return { results: [], cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, model: SONNET_MODEL_ID } };
      }
      const prompt = buildAuditorPrompt({ rows });
      const c = lazy();
      const response = await c.messages.create({
        model: SONNET_MODEL_ID,
        max_tokens: 4096,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        tools: [AUDIT_TOOL],
        tool_choice: { type: "tool", name: "submit_audit" },
      });
      const toolUse = response.content.find((b) => b.type === "tool_use");
      if (!toolUse || toolUse.type !== "tool_use") {
        throw new Error("auditor: model did not call submit_audit");
      }
      const parsed = toolUse.input as { results: AuditResultRaw[] };
      const inputTokens = response.usage?.input_tokens ?? 0;
      const outputTokens = response.usage?.output_tokens ?? 0;
      const costUsd = computeBedrockCost({
        model: "sonnet-4-6",
        inputTokens,
        outputTokens,
      });
      return {
        results: parsed.results.map((r) => ({
          id: r.id,
          trust: r.trust,
          verdict: r.verdict,
          redFlags: Array.isArray(r.redFlags) ? r.redFlags : [],
        })),
        cost: { inputTokens, outputTokens, costUsd, model: SONNET_MODEL_ID },
      };
    },

    async scoreFit(icp, rows) {
      if (rows.length === 0) {
        return { results: [], cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, model: HAIKU_MODEL_ID } };
      }
      const prompt = buildFitScoringPrompt({ icp, rows });
      const c = lazy();
      const response = await c.messages.create({
        model: HAIKU_MODEL_ID,
        max_tokens: 2048,
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
        tools: [FIT_TOOL],
        tool_choice: { type: "tool", name: "submit_fit_scores" },
      });
      const toolUse = response.content.find((b) => b.type === "tool_use");
      if (!toolUse || toolUse.type !== "tool_use") {
        throw new Error("fit scoring: model did not call submit_fit_scores");
      }
      const parsed = toolUse.input as { results: FitResultRaw[] };
      const inputTokens = response.usage?.input_tokens ?? 0;
      const outputTokens = response.usage?.output_tokens ?? 0;
      const costUsd = computeBedrockCost({
        model: "haiku-4-5",
        inputTokens,
        outputTokens,
      });
      return { results: parsed.results, cost: { inputTokens, outputTokens, costUsd, model: HAIKU_MODEL_ID } };
    },
  };
}
