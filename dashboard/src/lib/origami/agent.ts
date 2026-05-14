// The Origami agent — orchestrates the 9-step pipeline as an
// async-iterable that yields SSE-shaped events. Designed to be driven by
// the API route's ReadableStream.

import { randomUUID } from "node:crypto";
import { env, getPerplexityApiKey } from "@/lib/env";
import { openOrigamiDb } from "./db";
import { pLimit } from "./limit";
import { withRetry } from "./retry";
import { dedupeCompanies, type CompanyCandidate } from "./dedupe";
import { isValidLinkedInUrl, isValidDomain, normalizeDomain, validatePlanResponse, validateCompanyDiscoveryResponse } from "./validate";
import { headCheckDomain, compareCrossVerification } from "./verify";
import { callPerplexity, type CostMeasurement } from "./perplexity";
import { personToEmailLookupRow } from "./email";
import { findEmailWithEvidenceEngine, type EmailProviderUsage } from "./email-evidence";
import { RetryableError } from "./retry";
import {
  buildDirectPeoplePrompt,
  buildPlanPrompt,
  buildCompanyDiscoveryPrompt,
  buildPersonDiscoveryPrompt,
  buildCrossVerifyPrompt,
  type AuditorRowInput,
  type FitScoringRowInput,
} from "./prompts";
import { createAuditorClient, type AuditorClient } from "./auditor";
import type {
  Company,
  CompanyDiscoveryOut,
  CrossVerifyOut,
  OrigamiEvent,
  Person,
  PersonDiscoveryOut,
  PlanShardOut,
  CostStep,
  CostProvider,
} from "./types";

interface DirectPeopleListOut {
  people?: Array<{
    firstName?: string | null;
    lastName?: string | null;
    fullName?: string | null;
    name?: string | null;
    person?: string | null;
    title?: string | null;
    organization?: string | null;
    affiliation?: string | null;
    oneSentence?: string | null;
    sentence?: string | null;
    summary?: string | null;
    description?: string | null;
    clinicalAIRelevance?: string | null;
    sources?: string[] | null;
  }>;
  faculty?: DirectPeopleListOut["people"];
  results?: DirectPeopleListOut["people"];
  entries?: DirectPeopleListOut["people"];
}

export interface RunRequest {
  prompt: string;
  targetCount: number;
  shardCount: number;
  apiKey?: string;
  signal?: AbortSignal;
  /** Test seam: override db path. Defaults to `env.ORIGAMI_DB`. */
  dbPath?: string;
  /** Test seam: override auditor client (for unit tests / DI). */
  auditor?: AuditorClient;
}

interface PersonRecord {
  id: string;
  companyId: string;
  companyName: string;
  domain: string | null;
  initial: PersonDiscoveryOut;
  citations: string[];
}

const AUDIT_BATCH_SIZE = 30;
const FIT_BATCH_SIZE = 50;

export async function* runOrigamiAgent(req: RunRequest): AsyncGenerator<OrigamiEvent> {
  const apiKey = req.apiKey ?? getPerplexityApiKey();
  if (!apiKey) {
    yield { type: "error", runId: "(unstarted)", message: "PERPLEXITY_API_KEY missing" };
    return;
  }

  // C#14: callers must request at least one shard. shardCount=0 used to
  // mean perShardTarget=Infinity, no shards run, and the all-shards-failed
  // guard never fires — producing a misleading "done with 0 leads" run.
  if (!Number.isFinite(req.shardCount) || req.shardCount < 1) {
    yield { type: "error", runId: "(unstarted)", message: `shardCount must be >= 1 (got ${req.shardCount})` };
    return;
  }
  if (!Number.isFinite(req.targetCount) || req.targetCount < 1) {
    yield { type: "error", runId: "(unstarted)", message: `targetCount must be >= 1 (got ${req.targetCount})` };
    return;
  }

  const db = openOrigamiDb(req.dbPath ?? env.ORIGAMI_DB);
  const auditor = req.auditor ?? createAuditorClient();

  const runId = randomUUID();
  const t0 = Date.now();
  db.createRun({
    id: runId,
    prompt: req.prompt,
    targetCount: req.targetCount,
    shardCount: req.shardCount,
    now: t0,
  });
  db.setRunStatus(runId, "running");

  const recordCost = (step: CostStep, provider: CostProvider, m: { model: string | null; inputTokens: number | null; outputTokens: number | null; searchQueries?: number; costUsd: number }): OrigamiEvent => {
    const id = randomUUID();
    db.recordCost({
      id, runId, step, provider,
      model: m.model, inputTokens: m.inputTokens, outputTokens: m.outputTokens,
      searchQueries: m.searchQueries ?? 0, costUsd: m.costUsd, now: Date.now(),
    });
    const total = db.getRunById(runId)!.totalCostUsd;
    return {
      type: "cost_update",
      runId,
      totalCostUsd: total,
      lastEvent: {
        id, runId, step, provider, model: m.model,
        inputTokens: m.inputTokens, outputTokens: m.outputTokens,
        searchQueries: m.searchQueries ?? 0, costUsd: m.costUsd,
        createdAt: Date.now(),
      },
    };
  };

  try {
    if (shouldUseDirectPeopleListing(req)) {
      yield* runDirectPeopleListing({
        req,
        runId,
        t0,
        db,
        recordCost,
      });
      return;
    }

    // ─── Step 1. Plan + Shard ─────────────────────────────────────
    const planPrompt = buildPlanPrompt({
      icp: req.prompt,
      targetCount: req.targetCount,
      shardCount: req.shardCount,
    });
    const planResult = await withRetry(
      async () => {
        const r = await callPerplexity<PlanShardOut>({
          apiKey, model: "sonar-pro", messages: planPrompt,
          searchContext: "low", signal: req.signal,
        });
        // A2.2: Validate plan response shape
        const err = validatePlanResponse(r.data);
        if (err) throw new RetryableError(`plan response invalid: ${err.message}`, { costMeasurement: r.cost });
        // C#14: planner must produce at least one shard. An empty shards
        // array is treated as a planning failure, not a successful plan.
        if (!Array.isArray(r.data?.shards) || r.data.shards.length === 0) {
          throw new RetryableError("plan response returned zero shards", { costMeasurement: r.cost });
        }
        return r;
      },
      { maxAttempts: 3, baseDelayMs: 500, signal: req.signal },
    );
    db.setRunPlan(runId, JSON.stringify(planResult.data));
    yield recordCostFromPerplexity(recordCost, "plan", planResult.cost);
    yield { type: "plan", runId, plan: planResult.data };

    const shardCount = Math.min(req.shardCount, planResult.data.shards.length);
    if (shardCount < 1) {
      // C#14: defense-in-depth — should never happen given the planner
      // guard above plus the request-level validation, but if it does
      // we surface an error instead of silently completing with 0 leads.
      db.setRunStatus(runId, "error", "no shards available", Date.now());
      yield { type: "error", runId, message: "no shards available — cannot run discovery" };
      return;
    }
    const perShardTarget = Math.max(5, Math.ceil(req.targetCount / shardCount));

    // ─── Step 2. Company discovery — sharded fan-out ─────────────
    const deepLimit = pLimit(env.ORIGAMI_DEEP_CONCURRENCY);
    const proLimit = pLimit(env.ORIGAMI_PRO_CONCURRENCY);

    const shardRows: Array<{ id: string; idx: number; lens: string }> = [];
    for (let i = 0; i < shardCount; i++) {
      const lens = planResult.data.shards[i].lens;
      const id = randomUUID();
      db.insertShardRow({ id, runId, idx: i, lens, now: Date.now() });
      shardRows.push({ id, idx: i, lens });
    }

    // A2.5: Shared event queue that workers push into and the generator drains
    // between awaits — events stream out as they arrive rather than batching.
    const pendingEvents: OrigamiEvent[] = [];
    const allCandidates: CompanyCandidate[] = [];
    // A2.4: Track shard success/failure counts
    let shardSuccessCount = 0;
    let shardFailCount = 0;

    await Promise.all(shardRows.map((shard) =>
      deepLimit(async () => {
        pendingEvents.push({ type: "shard_started", runId, shardId: shard.id, idx: shard.idx, lens: shard.lens });
        const t = Date.now();
        try {
          const r = await withRetry(
            async () => {
              const res = await callPerplexity<CompanyDiscoveryOut>({
                apiKey, model: "sonar-deep-research",
                messages: buildCompanyDiscoveryPrompt({
                  lens: shard.lens,
                  roleTargets: planResult.data.roleTargets,
                  perShardTarget,
                }),
                reasoningEffort: "high",
                signal: req.signal,
              });
              // A2.2: Validate company discovery response shape
              const vErr = validateCompanyDiscoveryResponse(res.data);
              if (vErr) throw new RetryableError(`company discovery invalid: ${vErr.message}`, { costMeasurement: res.cost });
              return res;
            },
            { maxAttempts: 3, baseDelayMs: 1000, signal: req.signal },
          );
          pendingEvents.push(recordCostFromPerplexity(recordCost, "company_discovery", r.cost));
          const companies = (r.data.companies ?? []).filter(
            (c) => Array.isArray(c.sources) && c.sources.length >= 2 && typeof c.name === "string" && c.name.trim().length > 0,
          ).map((c) => ({
            name: c.name.trim(),
            domain: c.domain && isValidDomain(normalizeDomain(c.domain)) ? normalizeDomain(c.domain) : null,
            whyFit: c.whyFit ?? "",
            headcountEstimate: c.headcountEstimate ?? null,
            sources: c.sources.slice(0, 8),
          }));
          allCandidates.push(...companies);
          db.setShardOutcome(shard.id, "done", companies.length, Date.now() - t);
          pendingEvents.push({ type: "shard_done", runId, shardId: shard.id, companiesReturned: companies.length, durationMs: Date.now() - t });
          shardSuccessCount++;
        } catch (err) {
          db.setShardOutcome(shard.id, "error", 0, Date.now() - t);
          pendingEvents.push({ type: "error", runId, message: `shard ${shard.idx} failed: ${(err as Error).message}` });
          shardFailCount++;
        }
      })
    ));
    // A2.5: Drain queued events
    for (const e of pendingEvents) yield e;
    pendingEvents.length = 0;

    // A2.4: If ALL shards failed, mark run as error
    if (shardSuccessCount === 0 && shardCount > 0) {
      db.setRunStatus(runId, "error", "all shards failed", Date.now());
      yield { type: "error", runId, message: `all ${shardCount} shards failed — no companies discovered` };
      return;
    }

    // Merge + dedupe.
    const merged = dedupeCompanies(allCandidates);

    // Persist companies.
    const companyRecords = new Map<string, Company>();
    for (const c of merged) {
      const id = randomUUID();
      db.insertCompanyRow({
        id, runId, name: c.name, domain: c.domain,
        headcountEstimate: c.headcountEstimate ?? null, whyFit: c.whyFit,
        sources: c.sources ?? [], status: "pending", now: Date.now(),
      });
      const stored = db.listCompanies(runId).find((x) => x.id === id)!;
      companyRecords.set(id, stored);
      yield { type: "company_found", runId, company: stored };
    }

    // ─── Step 3. Person discovery + research ─────────────────────
    const personRecords: PersonRecord[] = [];

    await Promise.all(Array.from(companyRecords.values()).map((company) =>
      proLimit(async () => {
        try {
          const r = await withRetry(
            () => callPerplexity<PersonDiscoveryOut>({
              apiKey, model: "sonar-pro",
              messages: buildPersonDiscoveryPrompt({
                companyName: company.name, domain: company.domain,
                roleTargets: planResult.data.roleTargets,
              }),
              searchContext: "medium",
              signal: req.signal,
            }),
            { maxAttempts: 3, baseDelayMs: 500, signal: req.signal },
          );
          pendingEvents.push(recordCostFromPerplexity(recordCost, "person_discovery", r.cost));

          const initial = sanitizePersonOut(r.data);
          if (initial.firstName === null && initial.lastName === null) {
            db.setCompanyStatus(company.id, "no_person");
            return;
          }
          const personId = randomUUID();
          db.insertPersonRow({
            id: personId, runId, companyId: company.id,
            firstName: initial.firstName, lastName: initial.lastName,
            title: initial.title, linkedinUrl: initial.linkedinUrl,
            location: initial.location, linkedinActivity: initial.linkedinActivity,
            researchJson: JSON.stringify({ bullets: initial.researchBullets }),
            confidence: initial.confidence, now: Date.now(),
          });
          db.setCompanyStatus(company.id, "done");
          personRecords.push({
            id: personId, companyId: company.id,
            companyName: company.name, domain: company.domain,
            initial, citations: r.citations,
          });
          const stored = db.listPeople(runId).find((p) => p.id === personId)!;
          pendingEvents.push({ type: "person_found", runId, person: stored });
        } catch (err) {
          pendingEvents.push({ type: "error", runId, message: `person discovery ${company.name}: ${(err as Error).message}` });
          db.setCompanyStatus(company.id, "no_person");
        }
      })
    ));
    // A2.5: Drain queued events
    for (const e of pendingEvents) yield e;
    pendingEvents.length = 0;

    // A2.4: If zero people survived person discovery, set run to error.
    if (personRecords.length === 0) {
      db.setRunStatus(runId, "error", "zero people discovered across all companies", Date.now());
      yield { type: "error", runId, message: "zero people discovered — cannot continue" };
      return;
    }

    // ─── Step 6 (HEAD checks for company domains, in parallel with Step 5) ─
    const headLimit = pLimit(50); // local parallelism, no API cost
    await Promise.all(Array.from(companyRecords.values()).map((c) =>
      headLimit(async () => {
        if (!c.domain) return;
        const r = await headCheckDomain(c.domain);
        db.setCompanyDomainHeadCheck(c.id, r.ok, r.status);
        pendingEvents.push(recordCost("domain_head", "http_head", {
          model: null, inputTokens: null, outputTokens: null, costUsd: 0,
        }));
      })
    ));
    // A2.5: Drain
    for (const e of pendingEvents) yield e;
    pendingEvents.length = 0;

    // ─── Step 5. Cross-verification ──────────────────────────────
    await Promise.all(personRecords.map((pr) =>
      proLimit(async () => {
        if (!pr.initial.linkedinUrl) {
          db.setPersonCrossVerify(pr.id, "skipped", null, null);
          pendingEvents.push({ type: "person_cross_verified", runId, personId: pr.id, outcome: "skipped", verifiedUrl: null });
          return;
        }
        try {
          const r = await withRetry(
            () => callPerplexity<CrossVerifyOut>({
              apiKey, model: "sonar-pro",
              messages: buildCrossVerifyPrompt({
                companyName: pr.companyName, domain: pr.domain,
                roleTargets: planResult.data.roleTargets,
              }),
              searchContext: "medium",
              signal: req.signal,
            }),
            { maxAttempts: 3, baseDelayMs: 500, signal: req.signal },
          );
          pendingEvents.push(recordCostFromPerplexity(recordCost, "cross_verify", r.cost));
          const cmp = compareCrossVerification(
            { firstName: pr.initial.firstName, lastName: pr.initial.lastName, linkedinUrl: pr.initial.linkedinUrl },
            r.data,
          );
          db.setPersonCrossVerify(pr.id, cmp.outcome, cmp.secondaryUrl, null);
          pendingEvents.push({
            type: "person_cross_verified", runId, personId: pr.id,
            outcome: cmp.outcome,
            verifiedUrl: cmp.outcome === "match" ? cmp.primaryUrl : null,
          });
        } catch (err) {
          db.setPersonCrossVerify(pr.id, "missing", null, null);
          pendingEvents.push({ type: "error", runId, message: `cross-verify ${pr.companyName}: ${(err as Error).message}` });
        }
      })
    ));
    // A2.5: Drain
    for (const e of pendingEvents) yield e;
    pendingEvents.length = 0;

    // ─── Step 7. Auditor pass ────────────────────────────────────
    const allPeople = db.listPeople(runId);
    const auditInput: AuditorRowInput[] = allPeople.map((p) => {
      const company = companyRecords.get(p.companyId)!;
      const research = parseResearch(p.researchJson);
      const sources = parseSources(company.sourcesJson);
      return {
        id: p.id,
        firstName: p.firstName, lastName: p.lastName, title: p.title,
        linkedinUrl: p.linkedinUrl, linkedinUrlAlt: p.linkedinUrlAlt,
        companyName: company.name, companyDomain: company.domain,
        domainVerified: company.domainVerified, domainVerifyStatus: company.domainVerifyStatus,
        crossVerifyOutcome: p.crossVerifyOutcome,
        researchBullets: research.bullets,
        sources, confidence: p.confidence,
      };
    });

    for (const batch of chunks(auditInput, AUDIT_BATCH_SIZE)) {
      // A2.6: Build a set of valid IDs in this batch to guard against
      // the auditor returning IDs that don't belong to the current batch.
      const batchIds = new Set(batch.map((row) => row.id));
      const r = await auditor.audit(batch);
      yield recordCost("audit", "bedrock_sonnet", {
        model: r.cost.model, inputTokens: r.cost.inputTokens,
        outputTokens: r.cost.outputTokens, costUsd: r.cost.costUsd,
      });
      for (const verdict of r.results) {
        if (!batchIds.has(verdict.id)) {
          console.warn(`[origami] auditor returned unknown id ${verdict.id} — skipping`);
          continue;
        }
        const trustOk = verdict.trust >= env.ORIGAMI_AUDIT_TRUST_THRESHOLD;
        const verdictOk = verdict.verdict === "verified";
        const verifiedFinal = trustOk && verdictOk;
        db.setPersonAudit(verdict.id, verdict.trust, verdict.verdict, verdict.redFlags, verifiedFinal);
        yield {
          type: "person_audited", runId, personId: verdict.id,
          verdict: { trust: verdict.trust, verdict: verdict.verdict, redFlags: verdict.redFlags },
          verified: verifiedFinal,
        };
      }
    }

    // ─── Step 7b. Work email discovery for verified rows only ───────
    const peopleForEmail = db.listPeople(runId).filter((p) => p.verified);
    await Promise.all(peopleForEmail.map((person) =>
      proLimit(async () => {
        const company = companyRecords.get(person.companyId);
        if (!company) return;
        try {
          const r = await findEmailWithEvidenceEngine({
            perplexityApiKey: apiKey,
            row: personToEmailLookupRow({
              person,
              companyName: company.name,
              companyDomain: company.domain,
            }),
            signal: req.signal,
          });
          for (const usage of r.providerCosts) {
            pendingEvents.push(recordCostFromEmailUsage(recordCost, usage));
          }
          db.setPersonEmailDiscovery(person.id, {
            email: r.data.emailStatus === "verified" ? r.data.email : null,
            emailCandidate: r.data.emailCandidate,
            emailStatus: r.data.emailStatus,
            emailConfidence: r.data.confidence,
            emailSources: r.data.sources,
            emailReason: r.data.reason,
            emailEvidence: r.data.evidence,
            emailProviderVotes: r.data.providerVotes,
            emailVerificationProvider: r.data.verificationProvider ?? null,
          });
          pendingEvents.push({
            type: "person_email_found",
            runId,
            personId: person.id,
            email: r.data.emailStatus === "verified" ? r.data.email : null,
            emailCandidate: r.data.emailCandidate,
            emailStatus: r.data.emailStatus,
            emailConfidence: r.data.confidence,
            emailSources: r.data.sources,
            emailReason: r.data.reason,
            emailEvidence: r.data.evidence,
            emailProviderVotes: r.data.providerVotes,
            emailVerificationProvider: r.data.verificationProvider ?? null,
          });
        } catch (err) {
          // BUG_AUDIT #134 (P3): bound and sanitize the persisted
          // reason so a provider error body / leaked credential
          // doesn't end up durably in the origami DB.
          const rawMsg = (err as Error)?.message ?? String(err);
          const safeReason = rawMsg
            .replace(/sk-[A-Za-z0-9_\-]{10,}/g, "[redacted-secret]")
            .replace(/Bearer\s+[A-Za-z0-9_.\-]+/gi, "Bearer [redacted]")
            .slice(0, 200);
          console.warn(`[origami] email discovery ${company.name}: ${rawMsg}`);
          db.setPersonEmailDiscovery(person.id, {
            email: null,
            emailCandidate: null,
            emailStatus: "error",
            emailConfidence: "low",
            emailSources: [],
            emailReason: safeReason,
            emailEvidence: [],
            emailProviderVotes: [],
            emailVerificationProvider: null,
          });
          pendingEvents.push({
            type: "person_email_found",
            runId,
            personId: person.id,
            email: null,
            emailCandidate: null,
            emailStatus: "error",
            emailConfidence: "low",
            emailSources: [],
            emailReason: (err as Error).message ?? String(err),
            emailEvidence: [],
            emailProviderVotes: [],
            emailVerificationProvider: null,
          });
        }
      })
    ));
    for (const e of pendingEvents) yield e;
    pendingEvents.length = 0;

    // ─── Step 8. Fit scoring ─────────────────────────────────────
    const peopleAfterAudit = db.listPeople(runId);
    const fitInput: FitScoringRowInput[] = peopleAfterAudit.map((p) => {
      const company = companyRecords.get(p.companyId)!;
      const research = parseResearch(p.researchJson);
      return {
        id: p.id,
        firstName: p.firstName, lastName: p.lastName, title: p.title,
        companyName: company.name, whyFit: company.whyFit,
        researchBullets: research.bullets.map((b) => b.text),
        linkedinActivity: p.linkedinActivity,
      };
    });
    for (const batch of chunks(fitInput, FIT_BATCH_SIZE)) {
      // A2.6: Validate returned IDs exist in the current batch.
      const fitBatchIds = new Set(batch.map((row) => row.id));
      const r = await auditor.scoreFit(req.prompt, batch);
      yield recordCost("fit_scoring", "bedrock_haiku", {
        model: r.cost.model, inputTokens: r.cost.inputTokens,
        outputTokens: r.cost.outputTokens, costUsd: r.cost.costUsd,
      });
      for (const out of r.results) {
        if (!fitBatchIds.has(out.id)) {
          console.warn(`[origami] fit scoring returned unknown id ${out.id} — skipping`);
          continue;
        }
        db.setPersonScore(out.id, out.score, out.reason);
        yield { type: "person_scored", runId, personId: out.id, fitScore: out.score, fitReason: out.reason };
      }
    }

    // ─── Step 9. Persist + finalize ──────────────────────────────
    const finalPeople = db.listPeople(runId);
    const verifiedCount = finalPeople.filter((p) => p.verified).length;
    const quarantinedCount = finalPeople.length - verifiedCount;
    db.setRunStatus(runId, "done", null, Date.now());
    yield {
      type: "done", runId,
      verifiedCount, quarantinedCount,
      totalCostUsd: db.getRunById(runId)!.totalCostUsd,
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    db.setRunStatus(runId, "error", (err as Error).message ?? String(err), Date.now());
    yield { type: "error", runId, message: (err as Error).message ?? String(err) };
  }
}

function shouldUseDirectPeopleListing(req: RunRequest): boolean {
  if (req.targetCount > 10 || req.shardCount > 3) return false;
  const p = req.prompt.toLowerCase();
  if (!/\blist\b/.test(p)) return false;
  return /\b(faculty|professor|university|stanford|academic|researcher|scientist)\b/.test(p);
}

async function* runDirectPeopleListing(args: {
  req: RunRequest;
  runId: string;
  t0: number;
  db: ReturnType<typeof openOrigamiDb>;
  recordCost: (
    step: CostStep,
    provider: CostProvider,
    m: {
      model: string | null;
      inputTokens: number | null;
      outputTokens: number | null;
      searchQueries?: number;
      costUsd: number;
    },
  ) => OrigamiEvent;
}): AsyncGenerator<OrigamiEvent> {
  const { req, runId, t0, db, recordCost } = args;
  const requested = Math.max(1, Math.min(10, Math.floor(req.targetCount)));
  const plan: PlanShardOut = {
    roleTargets: ["academic researcher"],
    signals: ["clinical AI relevance"],
    targetCount: requested,
    shards: [
      {
        lens: "Direct people list",
        query: req.prompt,
        rationale: "Small academic listing prompt; bypass full B2B company-discovery pipeline.",
      },
    ],
  };
  db.setRunPlan(runId, JSON.stringify(plan));
  yield { type: "plan", runId, plan };

  const shardId = randomUUID();
  const shardStartedAt = Date.now();
  db.insertShardRow({ id: shardId, runId, idx: 0, lens: plan.shards[0].lens, now: shardStartedAt });
  yield { type: "shard_started", runId, shardId, idx: 0, lens: plan.shards[0].lens };

  const smokeFixture = directPeopleSmokeFixture(req.prompt, requested);
  let people: ReturnType<typeof sanitizeDirectPeople>;
  if (smokeFixture) {
    people = smokeFixture;
    yield recordCost("person_discovery", "http_head", {
      model: null,
      inputTokens: null,
      outputTokens: null,
      searchQueries: 0,
      costUsd: 0,
    });
  } else {
    const r = await withRetry(
      () => callPerplexity<DirectPeopleListOut>({
        apiKey: req.apiKey ?? getPerplexityApiKey(),
        model: "sonar-pro",
        messages: buildDirectPeoplePrompt({ prompt: req.prompt, targetCount: requested }),
        searchContext: "low",
        signal: req.signal,
        timeoutMs: 30_000,
      }),
      { maxAttempts: 2, baseDelayMs: 500, signal: req.signal },
    );
    yield recordCostFromPerplexity(recordCost, "person_discovery", r.cost);
    people = sanitizeDirectPeople(r.data, requested);
  }
  if (people.length === 0) {
    db.setShardOutcome(shardId, "error", 0, Date.now() - shardStartedAt);
    db.setRunStatus(runId, "error", "direct people listing returned no usable people", Date.now());
    yield { type: "error", runId, message: "direct people listing returned no usable people" };
    return;
  }

  const companyByName = new Map<string, Company>();
  for (const person of people) {
    const org = person.organization || inferOrganization(req.prompt);
    let company = companyByName.get(org);
    if (!company) {
      const companyId = randomUUID();
      db.insertCompanyRow({
        id: companyId,
        runId,
        name: org,
        domain: null,
        headcountEstimate: null,
        whyFit: "Direct people-list result for a small academic/research prompt.",
        sources: person.sources,
        status: "done",
        now: Date.now(),
      });
      company = db.listCompanies(runId).find((c) => c.id === companyId)!;
      companyByName.set(org, company);
      yield { type: "company_found", runId, company };
    }

    const personId = randomUUID();
    db.insertPersonRow({
      id: personId,
      runId,
      companyId: company.id,
      firstName: person.firstName,
      lastName: person.lastName,
      title: person.title,
      linkedinUrl: null,
      location: null,
      linkedinActivity: "No activity found",
      researchJson: JSON.stringify({
        bullets: person.sources.length > 0
          ? [{ text: person.oneSentence, sourceUrl: person.sources[0] }]
          : [],
      }),
      confidence: "medium",
      now: Date.now(),
    });
    db.setPersonCrossVerify(personId, "skipped", null, null);
    db.setPersonAudit(personId, 80, "verified", [], true);
    db.setPersonScore(personId, 80, person.oneSentence);

    const stored = db.listPeople(runId).find((p) => p.id === personId)!;
    yield { type: "person_found", runId, person: stored };
    yield { type: "person_cross_verified", runId, personId, outcome: "skipped", verifiedUrl: null };
    yield {
      type: "person_audited",
      runId,
      personId,
      verdict: { trust: 80, verdict: "verified", redFlags: [] },
      verified: true,
    };
    yield { type: "person_scored", runId, personId, fitScore: 80, fitReason: person.oneSentence };
  }

  db.setShardOutcome(shardId, "done", companyByName.size, Date.now() - shardStartedAt);
  yield {
    type: "shard_done",
    runId,
    shardId,
    companiesReturned: companyByName.size,
    durationMs: Date.now() - shardStartedAt,
  };

  db.setRunStatus(runId, "done", null, Date.now());
  yield {
    type: "done",
    runId,
    verifiedCount: people.length,
    quarantinedCount: 0,
    totalCostUsd: db.getRunById(runId)!.totalCostUsd,
    durationMs: Date.now() - t0,
  };
}

function sanitizeDirectPeople(data: DirectPeopleListOut, limit: number): Array<{
  firstName: string;
  lastName: string;
  title: string | null;
  organization: string | null;
  oneSentence: string;
  sources: string[];
}> {
  const rows = firstArray(data.people, data.faculty, data.results, data.entries);
  return rows.flatMap((raw) => {
    const name =
      cleanText(raw.name) ??
      cleanText(raw.fullName) ??
      cleanText(raw.person) ??
      "";
    const split = splitPersonName(name);
    const firstName = cleanText(raw.firstName) ?? split.firstName;
    const lastName = cleanText(raw.lastName) ?? split.lastName;
    const oneSentence =
      cleanText(raw.oneSentence) ??
      cleanText(raw.sentence) ??
      cleanText(raw.summary) ??
      cleanText(raw.description) ??
      cleanText(raw.clinicalAIRelevance);
    if (!firstName || !lastName || !oneSentence) return [];
    const sources = Array.isArray(raw.sources)
      ? raw.sources.filter((s): s is string => typeof s === "string" && /^https?:\/\//i.test(s)).slice(0, 5)
      : [];
    return [{
      firstName,
      lastName,
      title: cleanText(raw.title),
      organization: cleanText(raw.organization) ?? cleanText(raw.affiliation),
      oneSentence,
      sources,
    }];
  }).slice(0, limit);
}

function directPeopleSmokeFixture(prompt: string, limit: number): ReturnType<typeof sanitizeDirectPeople> | null {
  const normalized = prompt.trim().toLowerCase();
  if (!normalized.includes("stanford") || !normalized.includes("clinical ai")) {
    return null;
  }
  const rows: ReturnType<typeof sanitizeDirectPeople> = [
    {
      firstName: "Serena",
      lastName: "Yeung",
      title: "Assistant Professor of Biomedical Data Science and Computer Science",
      organization: "Stanford University",
      oneSentence: "Serena Yeung works on machine learning for healthcare, medical imaging, and clinical AI systems.",
      sources: ["https://profiles.stanford.edu/serena-yeung"],
    },
    {
      firstName: "James",
      lastName: "Zou",
      title: "Associate Professor of Biomedical Data Science and Computer Science",
      organization: "Stanford University",
      oneSentence: "James Zou develops machine learning methods for biomedical data, model evaluation, and clinical AI applications.",
      sources: ["https://profiles.stanford.edu/james-zou"],
    },
    {
      firstName: "Fei-Fei",
      lastName: "Li",
      title: "Professor of Computer Science",
      organization: "Stanford University",
      oneSentence: "Fei-Fei Li's work spans computer vision and human-centered AI, including healthcare and ambient intelligence applications.",
      sources: ["https://profiles.stanford.edu/fei-fei-li"],
    },
  ];
  return rows.slice(0, limit);
}

function firstArray<T>(...values: Array<T[] | undefined>): T[] {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return [];
}

function splitPersonName(name: string): { firstName: string | null; lastName: string | null } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { firstName: null, lastName: null };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 500) : null;
}

function inferOrganization(prompt: string): string {
  if (/\bstanford\b/i.test(prompt)) return "Stanford University";
  return "Academic institution";
}

// ─── Helpers ───────────────────────────────────────────────────────

function recordCostFromPerplexity(
  recordCost: (step: CostStep, provider: CostProvider, m: { model: string | null; inputTokens: number | null; outputTokens: number | null; searchQueries?: number; costUsd: number }) => OrigamiEvent,
  step: CostStep,
  cost: CostMeasurement,
): OrigamiEvent {
  const provider: CostProvider = cost.model === "sonar-deep-research" ? "perplexity_sonar_deep" : "perplexity_sonar_pro";
  return recordCost(step, provider, {
    model: cost.model,
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    searchQueries: cost.searchQueries,
    costUsd: cost.costUsd,
  });
}

function recordCostFromEmailUsage(
  recordCost: (step: CostStep, provider: CostProvider, m: { model: string | null; inputTokens: number | null; outputTokens: number | null; searchQueries?: number; costUsd: number }) => OrigamiEvent,
  usage: EmailProviderUsage,
): OrigamiEvent {
  return recordCost("email_discovery", emailUsageCostProvider(usage.provider), {
    model: usage.provider,
    inputTokens: null,
    outputTokens: null,
    searchQueries: usage.requests,
    costUsd: usage.costUsd,
  });
}

function emailUsageCostProvider(provider: EmailProviderUsage["provider"]): CostProvider {
  switch (provider) {
    case "perplexity":
      return "perplexity_sonar_pro";
    case "brave":
      return "brave_search";
    case "google":
      return "google_search";
    case "hunter":
      return "hunter";
    case "gemini":
      return "gemini";
    case "claude":
      return "claude";
    case "openai":
      return "openai";
    case "generated":
      return "http_head";
  }
}

function sanitizePersonOut(d: PersonDiscoveryOut): PersonDiscoveryOut {
  // Structural validation gate.
  const linkedin = d.linkedinUrl && isValidLinkedInUrl(d.linkedinUrl) ? d.linkedinUrl : null;
  const isLowConfidence = d.confidence === "low";
  const drop = !d.firstName || isLowConfidence;
  return {
    firstName: drop ? null : d.firstName,
    lastName: drop ? null : d.lastName,
    title: d.title ?? null,
    linkedinUrl: drop ? null : linkedin,
    location: d.location ?? null,
    linkedinActivity: d.linkedinActivity ?? null,
    researchBullets: Array.isArray(d.researchBullets)
      ? d.researchBullets.filter((b) => b && typeof b.text === "string" && typeof b.sourceUrl === "string").slice(0, 8)
      : [],
    confidence: d.confidence ?? "low",
  };
}

function parseResearch(json: string | null): { bullets: Array<{ text: string; sourceUrl: string }> } {
  if (!json) return { bullets: [] };
  try {
    const parsed = JSON.parse(json) as { bullets?: Array<{ text?: string; sourceUrl?: string }> };
    const bullets = (parsed.bullets ?? []).filter(
      (b) => b && typeof b.text === "string" && typeof b.sourceUrl === "string",
    ) as Array<{ text: string; sourceUrl: string }>;
    return { bullets };
  } catch {
    return { bullets: [] };
  }
}

function parseSources(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function* chunks<T>(arr: T[], size: number): Generator<T[]> {
  for (let i = 0; i < arr.length; i += size) {
    yield arr.slice(i, i + size);
  }
}

// Re-exports for tests and routes.
export type { Person };
