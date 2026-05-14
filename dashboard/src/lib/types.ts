export type Actor = "user" | "agent" | "claude-code" | "codex" | "cron" | "system" | "daemon";

export type ActionType =
  | "message"
  | "tool_call"
  | "tool_result"
  | "channel_send"
  | "file_write"
  | "decision"
  | "session_start"
  | "reconciliation-correct"
  | "reconciliation-answer"
  | "reconciliation-error"
  // BUG_AUDIT #125 — durable record that a reconciliation proposal is
  // queued waiting on a human approval (not yet applied, not silently
  // dropped on audit failure).
  | "reconciliation-pending-approval";

export interface SessionEvent {
  id: string;
  sessionId: string;
  parentId: string | null;
  timestamp: string; // ISO
  actor: Actor;
  actionType: ActionType;
  text: string;
  raw: unknown;
}

export interface SessionMeta {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  cwd?: string;
  events: number;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
}

export interface KGNode {
  id: string;
  label: string;
  group?: string;
  episodes?: number;
  lastSeen?: string;
}

export interface KGEdge {
  source: string;
  target: string;
  label?: string;
  weight?: number;
}

export interface KGGraph {
  nodes: KGNode[];
  edges: KGEdge[];
}

export interface ActionRun {
  id: string;
  type: "claude" | "codex" | "cron" | "outbound";
  prompt: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "ok" | "error";
  output?: string;
  artifacts?: string[];
  error?: string;
}

export interface CampaignMeta {
  slug: string;
  createdAt: string;
  vendor?: "heyreach" | "phantombuster" | "expandi" | "lemlist" | null;
  template?: string;
  targetCount: number;
  sentCount: number;
}

export interface HealthReport {
  ok: boolean;
  port: number;
  uptime: number;
  gateway: "connected" | "disconnected" | "unknown";
  audit: "ok" | "error";
  watcher: "running" | "stopped";
  gbrain: "ok" | "warn" | "error" | "unknown";
  gbrainHealthScore?: number;
  qdrant?: "ok" | "error" | "unknown";
  episodeCount?: number;
  leadsDb?: "ok" | "missing" | "error";
}
