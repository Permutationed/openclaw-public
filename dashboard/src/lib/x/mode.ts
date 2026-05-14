import { promises as fs } from "node:fs";
import { join } from "node:path";
import { env } from "@/lib/env";
import { withLock, writeFileAtomic } from "@/lib/x/locks";

export type Pipeline = "posts" | "replies";
export type GateMode = "draft_only" | "approval" | "auto_post";
export type XSender = "postiz" | "browser";

export interface ModeConfig {
  posts: GateMode;
  replies: GateMode;
  /**
   * Which sender new drafts use. `postiz` hits the paid REST API; `browser`
   * drives a headless Playwright session against x.com using the persistent
   * profile bootstrapped by `bun scripts/login-x.ts`.
   *
   * In-flight queue items keep the vendor stamped at enqueue time — flipping
   * `activeSender` only affects future drafts.
   */
  activeSender: XSender;
}

const DEFAULT_MODE: ModeConfig = {
  posts: "draft_only",
  replies: "draft_only",
  activeSender: "postiz",
};

const VALID_MODES: ReadonlySet<GateMode> = new Set([
  "draft_only",
  "approval",
  "auto_post",
]);

const VALID_SENDERS: ReadonlySet<XSender> = new Set(["postiz", "browser"]);

function xConfigDir(): string {
  return join(env.HOME, ".openclaw", "dashboard", "channels", "x");
}

function modePath(): string {
  return join(xConfigDir(), "mode.json");
}

function pausedPath(): string {
  return join(xConfigDir(), "paused.json");
}

export async function loadMode(): Promise<ModeConfig> {
  try {
    const raw = await fs.readFile(modePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<ModeConfig>;
    return {
      posts: VALID_MODES.has(parsed.posts as GateMode)
        ? (parsed.posts as GateMode)
        : DEFAULT_MODE.posts,
      replies: VALID_MODES.has(parsed.replies as GateMode)
        ? (parsed.replies as GateMode)
        : DEFAULT_MODE.replies,
      activeSender: VALID_SENDERS.has(parsed.activeSender as XSender)
        ? (parsed.activeSender as XSender)
        : DEFAULT_MODE.activeSender,
    };
  } catch {
    return { ...DEFAULT_MODE };
  }
}

export async function setMode(pipeline: Pipeline, mode: GateMode): Promise<ModeConfig> {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`invalid mode: ${mode}`);
  }
  return withLock("x-mode", async () => {
    const current = await loadMode();
    const next: ModeConfig = { ...current, [pipeline]: mode };
    await writeFileAtomic(modePath(), JSON.stringify(next, null, 2));
    return next;
  });
}

export async function setActiveSender(sender: XSender): Promise<ModeConfig> {
  if (!VALID_SENDERS.has(sender)) {
    throw new Error(`invalid sender: ${sender}`);
  }
  return withLock("x-mode", async () => {
    const current = await loadMode();
    const next: ModeConfig = { ...current, activeSender: sender };
    await writeFileAtomic(modePath(), JSON.stringify(next, null, 2));
    return next;
  });
}

/**
 * The kill switch's failure mode is fail-CLOSED: a malformed/torn paused.json
 * is treated as paused, not as "not paused". Combined with atomic writes in
 * setPaused, this means an interrupted write can never accidentally resume
 * outbound traffic.
 */
export async function isPaused(): Promise<boolean> {
  let raw: string;
  try {
    raw = await fs.readFile(pausedPath(), "utf8");
  } catch {
    return false; // file absent → not paused (intended initial state)
  }
  try {
    const parsed = JSON.parse(raw) as { paused?: boolean };
    return Boolean(parsed.paused);
  } catch {
    console.warn("[x/mode] paused.json is malformed; treating as paused (fail-closed)");
    return true;
  }
}

export async function setPaused(paused: boolean): Promise<void> {
  await withLock("x-paused", async () => {
    await writeFileAtomic(
      pausedPath(),
      JSON.stringify({ paused, updatedAt: new Date().toISOString() }, null, 2),
    );
  });
}
