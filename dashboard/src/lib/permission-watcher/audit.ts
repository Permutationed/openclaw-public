import { appendEvent } from "@/server/audit";
import type { DetectedDialog } from "./detector";

export type PermissionDecision =
  | "perm.detected"
  | "perm.detected-skipped-duplicate-click"
  | "perm.auto-allow"
  | "perm.user-allow"
  | "perm.user-deny"
  | "perm.timeout-deny"
  | "perm.anomaly-brake-tripped"
  | "perm.stale-decision";

export interface RecordDecisionInput {
  decision: PermissionDecision;
  dialog?: DetectedDialog;
  what?: string;
  meta?: Record<string, unknown>;
}

export function recordPermissionDecision(input: RecordDecisionInput): void {
  const what =
    input.what ??
    (input.dialog
      ? `${input.dialog.requestingApp} → ${input.dialog.permissionTarget}`
      : input.decision);
  try {
    appendEvent({
      ts: Date.now(),
      kind: input.decision,
      what,
      actor: "system",
      meta: {
        ...(input.dialog ?? {}),
        ...(input.meta ?? {}),
      },
    });
  } catch (err) {
    console.warn("[permission-watcher] audit failed:", (err as Error).message);
  }
}
