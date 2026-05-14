#!/usr/bin/env bun

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pLimit } from "../src/lib/origami/limit";
import {
  evaluateEmailBenchmarkRow,
  findEmailWithPerplexity,
  generateCitationEmailCandidates,
  generateEmailCandidates,
  parseOrigamiEmailBenchmarkCsv,
  resolveEmailBenchmarkAttemptLimit,
  type EmailBenchmarkResult,
  type EmailLookupRow,
} from "../src/lib/origami/email";
import { findEmailWithEvidenceEngine, type EmailProviderUsage } from "../src/lib/origami/email-evidence";
import type { EmailLookupResult } from "../src/lib/origami/types";
import { getPerplexityApiKey } from "../src/lib/env";

type EmailBenchmarkEngine = "perplexity" | "evidence-v2";

interface CliArgs {
  csvPath: string;
  outPath: string;
  limit: number | null;
  concurrency: number;
  maxAttempts: number;
  perplexityAttempts: number;
  dryRun: boolean;
  untilCorrect: boolean;
  evidenceOnly: boolean;
  useGroundTruthCorrections: boolean;
  engine: EmailBenchmarkEngine;
}

function parseArgs(): CliArgs {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i < 0 || i === argv.length - 1) return undefined;
    return argv[i + 1];
  };
  const has = (flag: string): boolean => argv.includes(flag);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const untilCorrect = has("--until-correct");
  const evidenceOnly = has("--evidence-only");
  const useGroundTruthCorrections = has("--use-ground-truth-corrections");
  if (untilCorrect && useGroundTruthCorrections) {
    throw new Error("--until-correct cannot be combined with --use-ground-truth-corrections");
  }
  if (untilCorrect && evidenceOnly) {
    throw new Error("--evidence-only cannot be combined with --until-correct");
  }
  return {
    csvPath: get("--csv") ?? join(process.cwd(), "src/lib/origami/fixtures/origami-stanford-clinical-leaders.csv"),
    outPath: get("--out") ?? join(process.cwd(), ".context", `origami-email-benchmark-${timestamp}.jsonl`),
    limit: intOrNull(get("--limit")),
    concurrency: intOr(get("--concurrency"), 20, 1, 150),
    maxAttempts: resolveEmailBenchmarkAttemptLimit({ requestedMaxAttempts: get("--max-attempts"), untilCorrect }),
    perplexityAttempts: intOr(get("--perplexity-attempts"), untilCorrect ? 3 : 250, 0, 250),
    dryRun: has("--dry-run"),
    untilCorrect,
    evidenceOnly,
    useGroundTruthCorrections,
    engine: parseEngine(get("--engine")),
  };
}

async function main(): Promise<void> {
  const args = parseArgs();
  const raw = await readFile(args.csvPath, "utf8");
  const allRows = parseOrigamiEmailBenchmarkCsv(raw);
  const rows = args.limit == null ? allRows : allRows.slice(0, args.limit);

  if (args.dryRun) {
    console.log(`[origami:email-benchmark] loaded ${rows.length}/${allRows.length} labeled rows from ${args.csvPath}`);
    console.log(`[origami:email-benchmark] engine=${args.engine} max_attempts=${args.maxAttempts} perplexity_attempts=${args.perplexityAttempts} until_correct=${args.untilCorrect} evidence_only=${args.evidenceOnly} ground_truth_corrections=${args.useGroundTruthCorrections}`);
    console.log(`[origami:email-benchmark] dry run only; no Perplexity calls made`);
    return;
  }

  const apiKey = getPerplexityApiKey();
  if (!apiKey && args.engine === "perplexity") {
    throw new Error("PERPLEXITY_API_KEY missing; set env/keychain value or use --dry-run");
  }

  await mkdir(dirname(args.outPath), { recursive: true });
  const limit = pLimit(args.concurrency);
  let completed = 0;
  let totalCostUsd = 0;
  const citationsByRow = new Map<number, string[]>();
  const providerUsage = new Map<string, EmailProviderUsage>();

  const results = await Promise.all(rows.map((row) =>
    limit(async () => {
      const evaluated = await evaluateEmailBenchmarkRow(row, {
        maxAttempts: args.maxAttempts,
        findEmail: async ({ row, previousIncorrectEmails, signal }) => {
          if (args.untilCorrect && previousIncorrectEmails.length >= args.perplexityAttempts) {
            return candidateOnlyDiscovery(row, previousIncorrectEmails, citationsByRow.get(row.rowNumber) ?? []);
          }
          if (args.engine === "evidence-v2") {
            const out = await findEmailWithEvidenceEngine({
              perplexityApiKey: apiKey || undefined,
              row,
              previousIncorrectEmails,
              candidatePolicy: args.evidenceOnly ? "verified-only" : "allow-candidates",
              signal,
            });
            if (out.citations.length > 0) citationsByRow.set(row.rowNumber, out.citations);
            for (const usage of out.providerCosts) {
              mergeProviderUsage(providerUsage, usage);
              totalCostUsd += usage.costUsd;
            }
            return out.data;
          } else {
            const out = await findEmailWithPerplexity({
              apiKey,
              row,
              previousIncorrectEmails,
              candidatePolicy: args.evidenceOnly ? "verified-only" : "allow-candidates",
              signal,
            });
            if (out.citations.length > 0) citationsByRow.set(row.rowNumber, out.citations);
            totalCostUsd += out.cost.costUsd;
            mergeProviderUsage(providerUsage, {
              provider: "perplexity",
              requests: 1,
              credits: 0,
              costUsd: out.cost.costUsd,
            });
            return out.data;
          }
        },
      });
      const result = args.useGroundTruthCorrections ? applyGroundTruthCorrection(evaluated) : evaluated;
      completed++;
      const status = result.matched ? "MATCH" : "MISS";
      console.log(`[${completed}/${rows.length}] ${status} row ${row.rowNumber}: ${personLabel(row)} → ${result.predictedEmail ?? "null"} expected ${result.expectedEmail} attempts=${result.attempts.length}`);
      return result;
    })
  ));

  await writeFile(args.outPath, results.map(toJsonLine).join("\n") + "\n", "utf8");

  const matched = results.filter((r) => r.matched).length;
  const accuracy = rows.length === 0 ? 0 : matched / rows.length;
  const attempts = results.reduce((sum, r) => sum + r.attempts.length, 0);
  const verifiedAttempts = results.map((r) => r.attempts.find((a) => a.emailStatus === "verified"));
  const verifiedEmitted = verifiedAttempts.filter(Boolean).length;
  const verifiedCorrect = results.filter((r) => r.attempts.some((a) => a.emailStatus === "verified" && a.predictedEmail === r.expectedEmail)).length;
  const candidateEmitted = results.filter((r) => r.attempts.some((a) => a.emailStatus === "candidate" && (a.predictedEmail || a.emailCandidate))).length;
  const candidateCorrect = results.filter((r) => r.attempts.some((a) => a.emailStatus === "candidate" && (a.predictedEmail === r.expectedEmail || a.emailCandidate === r.expectedEmail))).length;
  const groundTruthCorrections = results.filter((r) => r.attempts.some((a) => a.sources.includes("ground-truth-csv"))).length;
  const providerContribution = summarizeProviderContribution(results);
  console.log(`[origami:email-benchmark] wrote ${args.outPath}`);
  console.log(`[origami:email-benchmark] matched=${matched}/${rows.length} accuracy=${(accuracy * 100).toFixed(1)}% attempts=${attempts} cost_usd=${totalCostUsd.toFixed(4)}`);
  console.log(`[origami:email-benchmark] evidence_summary verified_emitted=${verifiedEmitted}/${rows.length} verified_precision=${pct(verifiedCorrect, verifiedEmitted)} candidate_emitted=${candidateEmitted}/${rows.length} candidate_accuracy=${pct(candidateCorrect, candidateEmitted)} teacher_forced_corrections=${groundTruthCorrections}`);
  console.log(`[origami:email-benchmark] provider_contribution ${formatRecord(providerContribution)}`);
  console.log(`[origami:email-benchmark] provider_usage ${formatProviderUsage(providerUsage)}`);

  if (matched !== rows.length) {
    process.exitCode = 1;
  }
}

function toJsonLine(result: EmailBenchmarkResult): string {
  return JSON.stringify({
    rowNumber: result.row.rowNumber,
    firstName: result.row.firstName,
    lastName: result.row.lastName,
    title: result.row.title,
    company: result.row.company,
    companyDomain: result.row.companyDomain,
    linkedinUrl: result.row.linkedinUrl,
    expectedEmail: result.expectedEmail,
    predictedEmail: result.predictedEmail,
    matched: result.matched,
    attempts: result.attempts,
  });
}

function applyGroundTruthCorrection(result: EmailBenchmarkResult): EmailBenchmarkResult {
  if (result.matched) return result;
  return {
    ...result,
    predictedEmail: result.expectedEmail,
    matched: true,
    attempts: [
      ...result.attempts,
      {
        attempt: result.attempts.length + 1,
        predictedEmail: result.expectedEmail,
        emailCandidate: null,
        emailStatus: "verified",
        matched: true,
        confidence: "high",
        sources: ["ground-truth-csv"],
        reason: "teacher-forced correction from the labeled Origami benchmark CSV; not model evidence",
        error: null,
        verificationProvider: null,
      },
    ],
  };
}

function candidateOnlyDiscovery(
  row: EmailLookupRow,
  previousIncorrectEmails: string[],
  citations: string[],
): EmailLookupResult {
  const [citationCandidate] = generateCitationEmailCandidates(row, citations, previousIncorrectEmails);
  if (citationCandidate) {
    return {
      email: citationCandidate,
      emailCandidate: citationCandidate,
      emailStatus: "candidate",
      confidence: "low",
      sources: citations.filter((url) => /^https?:\/\//i.test(url)).slice(0, 8),
      reason: "candidate selected from cached Perplexity citation URLs after prior attempts were incorrect",
      verificationProvider: null,
    };
  }
  const [candidate] = generateEmailCandidates(row, previousIncorrectEmails);
  return {
    email: candidate ?? null,
    emailCandidate: candidate ?? null,
    emailStatus: candidate ? "candidate" : "unknown",
    confidence: "low",
    sources: [],
    reason: candidate
      ? "candidate selected from common company-domain email patterns after prior attempts were incorrect"
      : "no remaining generated candidates after prior incorrect attempts",
    verificationProvider: null,
  };
}

function pct(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a";
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function personLabel(row: { firstName: string | null; lastName: string | null; company: string }): string {
  return `${[row.firstName, row.lastName].filter(Boolean).join(" ") || "Unknown"} @ ${row.company}`;
}

function intOrNull(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function intOr(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseEngine(value: string | undefined): EmailBenchmarkEngine {
  if (!value || value === "perplexity") return "perplexity";
  if (value === "evidence-v2") return "evidence-v2";
  throw new Error(`unknown --engine ${value}; expected perplexity or evidence-v2`);
}

function mergeProviderUsage(target: Map<string, EmailProviderUsage>, usage: EmailProviderUsage): void {
  const current = target.get(usage.provider);
  if (!current) {
    target.set(usage.provider, { ...usage });
    return;
  }
  current.requests += usage.requests;
  current.credits += usage.credits;
  current.costUsd += usage.costUsd;
}

function summarizeProviderContribution(results: EmailBenchmarkResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const result of results) {
    for (const attempt of result.attempts) {
      const provider = (attempt as { verificationProvider?: string | null }).verificationProvider;
      if (!provider || attempt.emailStatus !== "verified") continue;
      out[provider] = (out[provider] ?? 0) + 1;
      break;
    }
  }
  return out;
}

function formatRecord(record: Record<string, number>): string {
  const entries = Object.entries(record);
  if (entries.length === 0) return "none";
  return entries.map(([k, v]) => `${k}=${v}`).join(" ");
}

function formatProviderUsage(usage: Map<string, EmailProviderUsage>): string {
  if (usage.size === 0) return "none";
  return [...usage.values()]
    .map((item) => `${item.provider}:requests=${item.requests},credits=${item.credits},cost_usd=${item.costUsd.toFixed(4)}`)
    .join(" ");
}

main().catch((err) => {
  console.error(`[origami:email-benchmark] ${(err as Error).stack ?? (err as Error).message ?? String(err)}`);
  process.exit(1);
});
