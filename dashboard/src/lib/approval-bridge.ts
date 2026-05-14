/**
 * Tiny client for the OpenClaw approval bridge daemon (port 18791).
 * Used when a tool wants to gate a destructive action on human approval.
 *
 * The bridge runs as its own LaunchAgent (`ai.openclaw.approval-bridge`)
 * and pushes approval requests to Telegram. If the bridge is offline, the
 * helper degrades open: it returns `{ approved: false, reason: "bridge unreachable" }`
 * so the caller can decide whether to fail safe or proceed without gating.
 */

import { getSecret } from "@/lib/secrets";

const BRIDGE_BASE =
  process.env.APPROVAL_BRIDGE_URL ?? "http://127.0.0.1:18791";

function bridgeAuthHeaders(): Record<string, string> {
  const token = getSecret("APPROVAL_BRIDGE_TOKEN", "APPROVAL_BRIDGE_TOKEN");
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

export interface RequestApprovalInput {
  agent: string;
  prompt: string;
  context?: string;
  screenshotPath?: string;
  /** Long-poll timeout ms; bridge auto-denies after APPROVAL_TIMEOUT_MS anyway. */
  waitMs?: number;
}

export interface ApprovalResult {
  approved: boolean;
  status: "approved" | "denied" | "timed_out" | "pending" | "error";
  id?: string;
  decidedBy?: string;
  reason?: string;
}

export async function requestApproval(
  input: RequestApprovalInput,
): Promise<ApprovalResult> {
  let id: string;
  // D#9: race the initial POST against an AbortController so a bridge
  // that accepts the connection and never responds can't hang the caller
  // forever. Previously only the long-poll GET had a timeout, leaving an
  // uncovered hang window before `id` is returned.
  const postWaitMs = input.waitMs ?? 5 * 60_000;
  const postController = new AbortController();
  const postTimer = setTimeout(() => postController.abort(), postWaitMs);
  try {
    const r = await fetch(`${BRIDGE_BASE}/approval`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...bridgeAuthHeaders(),
      },
      body: JSON.stringify({
        agent: input.agent,
        prompt: input.prompt,
        context: input.context,
        screenshotPath: input.screenshotPath,
      }),
      signal: postController.signal,
    });
    if (!r.ok) {
      return {
        approved: false,
        status: "error",
        reason: `bridge POST /approval ${r.status}`,
      };
    }
    const j = (await r.json()) as { id: string };
    id = j.id;
  } catch (err) {
    const e = err as Error & { name?: string };
    if (e.name === "AbortError") {
      return {
        approved: false,
        status: "timed_out",
        reason: `bridge POST /approval timed out after ${postWaitMs}ms`,
      };
    }
    return {
      approved: false,
      status: "error",
      reason: `bridge unreachable: ${e.message}`,
    };
  } finally {
    clearTimeout(postTimer);
  }
  // BUG #43: previous code passed waitMs through to the bridge but did not
  // race the fetch against an outer timeout, so a bridge that never replies
  // would hang forever. Race the long-poll fetch against an AbortController
  // wired to waitMs + a small grace window. On timeout, return timed_out so
  // the caller can decide.
  const waitMs = input.waitMs ?? 5 * 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), waitMs + 5_000);
  try {
    const r = await fetch(
      `${BRIDGE_BASE}/approval/wait/${id}?timeoutMs=${waitMs}`,
      {
        method: "GET",
        headers: bridgeAuthHeaders(),
        signal: controller.signal,
      },
    );
    if (!r.ok) {
      return {
        approved: false,
        status: "error",
        id,
        reason: `bridge GET /approval/wait ${r.status}`,
      };
    }
    const j = (await r.json()) as {
      status: ApprovalResult["status"];
      decided_by?: string;
    };
    return {
      approved: j.status === "approved",
      status: j.status,
      id,
      decidedBy: j.decided_by,
    };
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      return {
        approved: false,
        status: "timed_out",
        id,
        reason: `bridge wait exceeded ${waitMs}ms`,
      };
    }
    return {
      approved: false,
      status: "error",
      id,
      reason: `bridge wait failed: ${(err as Error).message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
