import { proposeReconciliations } from "./qwen";
import type { ReconciliationInput, ReconciliationProposal, ProposerFn } from "./types";

export interface ComparatorOptions {
  minConfidence?: number;
  proposer?: ProposerFn;
}

export async function compareSources(
  input: ReconciliationInput,
  opts: ComparatorOptions = {},
): Promise<ReconciliationProposal[]> {
  const minConfidence = opts.minConfidence ?? 0.0;

  let raw: ReconciliationProposal[];
  if (opts.proposer) {
    // Custom proposer (test injection) — use as-is.
    raw = await opts.proposer(input);
  } else {
    // [BUG_AUDIT #027] Use returnResult:true so API/JSON failures surface as
    // errors rather than silently returning []. This lets the daemon's try/catch
    // around compareSources hold lastCycleAt for retry on the next tick.
    const result = await proposeReconciliations(input, { returnResult: true });
    if (!result.ok) {
      throw new Error(`[qwen] ${result.error}`);
    }
    raw = result.proposals;
  }

  const filtered = raw.filter((p) => {
    if (!p.memoryRef || typeof p.memoryRef !== "string") return false;
    if (!Array.isArray(p.evidence) || p.evidence.length === 0) return false;
    if (p.confidence < minConfidence) return false;
    return true;
  });

  const deduped = new Map<string, ReconciliationProposal>();
  for (const p of filtered) {
    const key = `${p.kind}|${p.memoryRef}|${p.newValue}`;
    const existing = deduped.get(key);
    if (!existing || p.confidence > existing.confidence) {
      deduped.set(key, p);
    }
  }

  return Array.from(deduped.values()).sort((a, b) => b.confidence - a.confidence);
}
