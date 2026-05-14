import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { campaignDir } from "@/lib/campaigns/targets";
import { senderLockFile } from "@/lib/linkedin-bot/sender-lock";
import type { SenderStatus } from "@/lib/linkedin-bot/runner";

export interface SenderStatusSnapshot extends SenderStatus {
  pid: number;
  updatedAt: string;
}

export function senderStatusFile(slug: string): string {
  return join(/* turbopackIgnore: true */ campaignDir(slug), "sender.status.json");
}

export async function writeSenderStatus(
  slug: string,
  status: SenderStatusSnapshot,
): Promise<void> {
  const file = senderStatusFile(slug);
  await fs.mkdir(/* turbopackIgnore: true */ campaignDir(slug), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(/* turbopackIgnore: true */ tmp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
  await fs.rename(/* turbopackIgnore: true */ tmp, file);
}

/**
 * Result of reading the sender status snapshot. Distinguishes the four
 * cases the caller may want to handle differently:
 *   - kind: "ok" — parsed successfully
 *   - kind: "missing" — ENOENT (no sender ever wrote a snapshot)
 *   - kind: "corrupt" — file present but JSON parse failed (BUG-A-18)
 *   - kind: "invalid" — JSON parsed but missing required pid field
 *
 * Backwards-compat: the snapshot is still returned via the `snapshot`
 * field for callers that expect `SenderStatusSnapshot | null`.
 */
export type SenderStatusReadResult =
  | { kind: "ok"; snapshot: SenderStatusSnapshot }
  | { kind: "missing"; snapshot: null }
  | { kind: "corrupt"; snapshot: null; reason: string }
  | { kind: "invalid"; snapshot: null; reason: string };

export async function readSenderStatusDetailed(
  slug: string,
): Promise<SenderStatusReadResult> {
  let raw: string;
  try {
    raw = await fs.readFile(/* turbopackIgnore: true */ senderStatusFile(slug), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing", snapshot: null };
    }
    return {
      kind: "corrupt",
      snapshot: null,
      reason: `read failed: ${(err as Error).message}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // BUG-A-18 (medium): a half-written .tmp visible mid-rename (rare on
    // local disk, possible on NFS / Spotlight indexing) was previously
    // collapsed into "null" by the bare catch — caller couldn't tell
    // "no sender" from "couldn't read sender state". Surface "corrupt"
    // so callers (e.g. the sender route's fallbackRunningStatus) can
    // display "unknown" instead of synthesizing a fake idle status.
    return {
      kind: "corrupt",
      snapshot: null,
      reason: "JSON parse failed (file may have been read mid-write)",
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return { kind: "invalid", snapshot: null, reason: "not a JSON object" };
  }
  const snapshot = parsed as SenderStatusSnapshot;
  if (!Number.isFinite(Number(snapshot.pid))) {
    return {
      kind: "invalid",
      snapshot: null,
      reason: "missing or non-numeric pid field",
    };
  }
  return { kind: "ok", snapshot };
}

export async function readSenderStatus(
  slug: string,
): Promise<SenderStatusSnapshot | null> {
  // Thin compat wrapper — collapses the detailed result back to the
  // historical (snapshot | null) shape for existing callers.
  const r = await readSenderStatusDetailed(slug);
  return r.snapshot;
}

export function readSenderLockPid(slug: string): number | null {
  const file = senderLockFile(slug);
  if (!existsSync(/* turbopackIgnore: true */ file)) return null;
  try {
    const raw = readFileSync(/* turbopackIgnore: true */ file, "utf8").trim();
    const pid = Number(raw.split(/\s+/)[0] ?? "");
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
