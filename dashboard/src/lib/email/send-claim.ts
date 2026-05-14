/**
 * Send-claim helper for the email pipeline.
 *
 * Closes BUG_AUDIT #024 / #025 / #026 / #105 / #106 (P1+P2). The shared
 * pattern is:
 *
 *   1. CLAIM   — append a `claim` line to a per-campaign claims log
 *                under a cross-process lock. The claim is keyed by
 *                a stable idempotency key (recipient email + per-row
 *                identity). If the key is already claimed, return
 *                `{ status: "duplicate" }` and skip the side effect.
 *   2. SEND    — perform the external side effect (Outlook send, draft
 *                push, etc.) without holding the lock so a slow vendor
 *                doesn't stall other workers.
 *   3. JOURNAL — append a terminal `sent` row (success or failure)
 *                under the lock. The terminal row records `ok` so
 *                completion derivation can filter by success.
 *
 * On crash between (2) and (3) the claim row remains; `loadClaimedKeys`
 * surfaces it so the recovery path can either reconcile by provider id
 * or mark it terminal-failed and schedule a retry. This is the
 * "send-then-journal" persistence the audit calls out.
 *
 * NOTE: this is a self-contained helper; existing callers are expected
 * to opt in. We keep it dependency-free (only `node:fs` + the in-repo
 * `withOsFileLock` / `appendJsonlLine` primitives) so it can be used
 * by both the campaigns runner and the leads draft pusher.
 */

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { withOsFileLock } from "@/lib/file-lock";

export interface ClaimRecord {
  /** Idempotency key — typically `${slug}:${normalizedEmail}` or similar. */
  key: string;
  /** Recipient email (lowercased) for forensic grep. */
  email: string;
  /** ISO timestamp when the claim was placed. */
  claimedAt: string;
}

export interface ClaimResult {
  status: "claimed" | "duplicate";
  /** Number of claim rows seen for this key after the (no-op) write. */
  count: number;
}

async function readJsonlLines(path: string): Promise<string[]> {
  try {
    const text = await fs.readFile(path, "utf8");
    return text.split("\n").filter((l) => l.trim().length > 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Returns the set of idempotency keys already claimed (and committed,
 * i.e. either still pending or terminally journaled). The two-file
 * model lets the caller distinguish in-flight claims from terminal
 * commits — on startup, any claim without a matching commit is the
 * "crashed mid-send" case.
 */
export async function loadClaimedKeys(claimsPath: string): Promise<Set<string>> {
  const lines = await readJsonlLines(claimsPath);
  const out = new Set<string>();
  for (const l of lines) {
    try {
      const row = JSON.parse(l) as Partial<ClaimRecord>;
      if (typeof row.key === "string" && row.key) out.add(row.key);
    } catch {
      // skip malformed line
    }
  }
  return out;
}

/**
 * Atomically claim an idempotency key. Holds `withOsFileLock` across
 * the read-modify-append cycle so two concurrent processes serialize.
 *
 * Returns `status: "duplicate"` if the key has already been claimed.
 * Otherwise appends the claim row and returns `status: "claimed"`.
 */
export async function claimRecipient(
  claimsPath: string,
  rec: ClaimRecord,
  opts: { timeoutMs?: number } = {},
): Promise<ClaimResult> {
  await fs.mkdir(dirname(claimsPath), { recursive: true });
  return withOsFileLock(
    claimsPath,
    async () => {
      const existing = await loadClaimedKeys(claimsPath);
      if (existing.has(rec.key)) {
        return { status: "duplicate" as const, count: existing.size };
      }
      await fs.appendFile(claimsPath, JSON.stringify(rec) + "\n", "utf8");
      return { status: "claimed" as const, count: existing.size + 1 };
    },
    { timeoutMs: opts.timeoutMs ?? 5_000 },
  );
}

/**
 * Append a terminal commit row to a journal under the same lock as
 * `claimRecipient`. Use this immediately after a successful (or
 * permanently-failed) external send.
 */
export async function commitJournalEntry(
  journalPath: string,
  row: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  await fs.mkdir(dirname(journalPath), { recursive: true });
  await withOsFileLock(
    journalPath,
    async () => {
      await fs.appendFile(journalPath, JSON.stringify(row) + "\n", "utf8");
    },
    { timeoutMs: opts.timeoutMs ?? 5_000 },
  );
}

/**
 * Compute the in-flight (claim-without-commit) set. Used by recovery
 * code on startup to find rows that need provider-side reconciliation
 * or a retry.
 */
export async function inFlightKeys(
  claimsPath: string,
  journalPath: string,
  extractKey: (commitRow: unknown) => string | null,
): Promise<string[]> {
  const claimed = await loadClaimedKeys(claimsPath);
  const committed = new Set<string>();
  const lines = await readJsonlLines(journalPath);
  for (const l of lines) {
    try {
      const row = JSON.parse(l) as unknown;
      const k = extractKey(row);
      if (k) committed.add(k);
    } catch {
      /* skip */
    }
  }
  return [...claimed].filter((k) => !committed.has(k));
}
