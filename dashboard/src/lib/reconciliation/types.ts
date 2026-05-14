export interface ReconciliationProposal {
  kind: "correct" | "answer";
  memoryRef: string;
  oldValue?: string;
  newValue: string;
  reason: string;
  evidence: Array<{ source: "granola" | "email"; ref: string; snippet: string }>;
  confidence: number;
}

export interface ReconciliationInput {
  hyperFacts: Array<{ ref: string; text: string }>;
  hyperOpenQuestions: string[];
  groundTruth: Array<{ source: "granola" | "email"; ref: string; text: string }>;
  maxProposals: number;
}

export type LambdaChatFn = (opts: {
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
}) => Promise<string>;

export type ProposerFn = (input: ReconciliationInput) => Promise<ReconciliationProposal[]>;
