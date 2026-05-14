import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { chromium as chromiumExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { env } from "@/lib/env";
import { acquirePidLockSync, releasePidLockSync } from "@/lib/pid-lock";

chromiumExtra.use(StealthPlugin());

export const PROFILE_DIR = join(env.HOME, ".openclaw", "dashboard", "playwright", "linkedin-profile");
export const STATE_FILE = join(env.HOME, ".openclaw", "dashboard", "linkedin", "state.json");
const PROFILE_LOCK_FILE = join(PROFILE_DIR, ".openclaw-profile.lock");

interface ContextEntry {
  context: BrowserContext;
  headless: boolean;
  refs: number;
}

let contextEntry: ContextEntry | null = null;
let acquireLock: Promise<void> = Promise.resolve();

const VIEWPORT = { width: 1280, height: 900 };

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

const LAUNCH_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--disable-features=IsolateOrigins,site-per-process",
  "--no-sandbox",
];

export interface ContextOpts {
  /** Force headed mode (for the first-time login flow). */
  headed?: boolean;
}

export class ContextBusyError extends Error {
  constructor(public refs: number, public headless: boolean) {
    super(
      `LinkedIn browser context is busy (refs=${refs}, headless=${headless}); cannot switch mode now`,
    );
    this.name = "ContextBusyError";
  }
}

/**
 * BUG #33 fix (medium): cross-process profile-dir lock so concurrent
 * `bun scripts/login-*.ts` + dashboard cannot both `launchPersistentContext`
 * the same profile dir, which corrupts Chrome's SingletonLock and trashes
 * cookies. Pure userspace O_EXCL marker file: any other process holding
 * the marker means we throw and refuse to launch.
 */
export class ProfileLockedError extends Error {
  public heldByPid: number;
  public file: string;
  constructor(info: { pid: number; file: string; raw?: string }) {
    super(
      `LinkedIn profile dir is locked by another process (pid=${info.pid}, file=${info.file}); ` +
        `stop the other process (e.g. \`bun scripts/login-linkedin.ts\`) before retrying`,
    );
    this.name = "ProfileLockedError";
    this.heldByPid = info.pid;
    this.file = info.file;
  }
  /**
   * BUG-A-56 (low): make the error JSON-serializable so route handlers
   * that do `JSON.stringify(err)` (or surface error metadata via
   * NextResponse.json) carry pid + file through to the operator's UI.
   * The default `Error` JSON shape drops these fields silently.
   */
  toJSON(): { name: string; message: string; heldByPid: number; file: string } {
    return {
      name: this.name,
      message: this.message,
      heldByPid: this.heldByPid,
      file: this.file,
    };
  }
}

/**
 * BUG-A-56 (low): typed catch helper for route handlers — surface a
 * structured error body when the failure is a ProfileLockedError, so the
 * dashboard UI can show pid + file rather than a flat string.
 */
export function profileLockErrorBody(
  err: unknown,
): { error: string; heldByPid?: number; file?: string } {
  if (err instanceof ProfileLockedError) {
    return {
      error: err.message,
      heldByPid: err.heldByPid,
      file: err.file,
    };
  }
  return { error: (err as Error)?.message ?? String(err) };
}

function acquireProfileLockSync(): void {
  acquirePidLockSync(PROFILE_LOCK_FILE, { errorClass: ProfileLockedError });
}

function releaseProfileLockSync(): void {
  releasePidLockSync(PROFILE_LOCK_FILE);
}

/**
 * Acquire the persistent LinkedIn context. Headed and headless cannot share a
 * profile dir at the same time, so we serialize and rotate.
 *
 * If a mode switch is requested while the existing context still has active
 * pages (refs > 0), throw `ContextBusyError` rather than tearing the context
 * down underneath an in-flight operation (BUG #5).
 */
export async function acquireContext(opts: ContextOpts = {}): Promise<BrowserContext> {
  const wantHeadless = !opts.headed;
  // Serialize acquires so we don't race two launches.
  const release = await lock();
  try {
    if (contextEntry && contextEntry.headless === wantHeadless) {
      contextEntry.refs += 1;
      return contextEntry.context;
    }
    if (contextEntry) {
      if (contextEntry.refs > 0) {
        throw new ContextBusyError(contextEntry.refs, contextEntry.headless);
      }
      // No active pages — safe to tear down and relaunch in requested mode.
      await closeContextEntry(contextEntry);
      contextEntry = null;
      // Drop the previous profile lock before relaunch.
      releaseProfileLockSync();
    }
    await fs.mkdir(PROFILE_DIR, { recursive: true });
    // Throws ProfileLockedError if another process owns the profile dir.
    acquireProfileLockSync();
    let context: BrowserContext;
    try {
      // BUG-A-25 (critical): if launchPersistentContext throws (Chromium
      // download missing, transient launch failure, etc.) we must release
      // the cross-process profile lock before propagating the error.
      // Otherwise this PID owns `.openclaw-profile.lock` indefinitely and
      // every subsequent LinkedIn operation throws ProfileLockedError until
      // the dashboard restarts.
      context = await chromiumExtra.launchPersistentContext(PROFILE_DIR, {
        headless: wantHeadless,
        viewport: VIEWPORT,
        userAgent: USER_AGENT,
        args: LAUNCH_ARGS,
        acceptDownloads: false,
        bypassCSP: false,
        locale: "en-US",
        timezoneId: "America/Los_Angeles",
      });
    } catch (err) {
      releaseProfileLockSync();
      throw err;
    }
    contextEntry = { context, headless: wantHeadless, refs: 1 };
    context.on("close", () => {
      if (contextEntry?.context === context) contextEntry = null;
      // Drop the cross-process profile lock when chrome exits unexpectedly.
      releaseProfileLockSync();
    });
    return context;
  } finally {
    release();
  }
}

export async function releaseContext(): Promise<void> {
  if (!contextEntry) return;
  contextEntry.refs = Math.max(0, contextEntry.refs - 1);
  // We deliberately keep the context alive (refs may go to 0); a new
  // acquire will reuse it. closeContext() forces teardown.
}

/**
 * Force-close the persistent context. Refuses while refs > 0 unless `force`
 * is passed; callers must drain or wait first.
 */
export async function closeContext(force = false): Promise<void> {
  const release = await lock();
  try {
    if (!contextEntry) return;
    if (contextEntry.refs > 0 && !force) {
      throw new ContextBusyError(contextEntry.refs, contextEntry.headless);
    }
    const entry = contextEntry;
    contextEntry = null;
    await closeContextEntry(entry);
    // Drop the cross-process profile lock so a subsequent process can
    // claim the dir without waiting for chrome to fully tear down.
    releaseProfileLockSync();
  } finally {
    release();
  }
}

export function getContextRefs(): { refs: number; headless: boolean } | null {
  if (!contextEntry) return null;
  return { refs: contextEntry.refs, headless: contextEntry.headless };
}

async function closeContextEntry(entry: ContextEntry): Promise<void> {
  try {
    await entry.context.close();
  } catch {
    /* swallow */
  }
}

/**
 * Run an async function with a fresh page on the persistent context. Page is
 * closed automatically; context is kept warm for reuse.
 */
export async function withPage<T>(
  fn: (page: Page) => Promise<T>,
  opts: ContextOpts = {},
): Promise<T> {
  const ctx = await acquireContext(opts);
  // Wrap newPage in try/finally so a newPage() failure still releases the
  // ref we incremented in acquireContext (BUG #27).
  let page: Page;
  try {
    page = await ctx.newPage();
  } catch (err) {
    await releaseContext();
    throw err;
  }
  try {
    return await fn(page);
  } finally {
    try { await page.close(); } catch { /* swallow */ }
    await releaseContext();
  }
}

/** Returns true if the persistent profile has a usable LinkedIn session. */
export async function checkLoggedIn(): Promise<{ loggedIn: boolean; checkedAt: string; reason?: string }> {
  try {
    return await withPage(async (page) => {
      page.setDefaultNavigationTimeout(20_000);
      const response = await page.goto("https://www.linkedin.com/feed/", {
        waitUntil: "domcontentloaded",
      });
      const finalUrl = page.url();
      const status = response?.status() ?? 0;
      const inFeed = /\/feed/i.test(finalUrl);
      const onLogin = /\/(login|uas|checkpoint|authwall)/i.test(finalUrl);
      const loggedIn = inFeed && status < 400 && !onLogin;
      return {
        loggedIn,
        checkedAt: new Date().toISOString(),
        reason: loggedIn ? undefined : `redirected to ${finalUrl}`,
      };
    });
  } catch (err) {
    return {
      loggedIn: false,
      checkedAt: new Date().toISOString(),
      reason: (err as Error).message,
    };
  }
}

function lock(): Promise<() => void> {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = acquireLock;
  acquireLock = next;
  return prev.then(() => release);
}
