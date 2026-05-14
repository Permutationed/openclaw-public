import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { chromium as chromiumExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { env } from "@/lib/env";
import { X_URLS, X_SELECTORS } from "@/lib/x/x-selectors";
import { acquirePidLockSync, releasePidLockSync } from "@/lib/pid-lock";

chromiumExtra.use(StealthPlugin());

export const X_PROFILE_DIR = join(env.HOME, ".openclaw", "dashboard", "playwright", "x-profile");
export const X_FAILURE_DIR = join(env.HOME, ".openclaw", "dashboard", "playwright", "x-failures");
const X_PROFILE_LOCK_FILE = join(X_PROFILE_DIR, ".openclaw-profile.lock");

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

export interface XContextOpts {
  /** Force headed mode (for the first-time login flow). */
  headed?: boolean;
}

export class XContextBusyError extends Error {
  constructor(public refs: number, public headless: boolean) {
    super(
      `X browser context is busy (refs=${refs}, headless=${headless}); cannot switch mode now`,
    );
    this.name = "XContextBusyError";
  }
}

/** Cross-process profile-dir lock; concurrent `launchPersistentContext` corrupts Chrome's SingletonLock. */
export class XProfileLockedError extends Error {
  public heldByPid: number;
  public file: string;
  constructor(info: { pid: number; file: string; raw?: string }) {
    super(
      `X profile dir is locked by another process (pid=${info.pid}, file=${info.file}); ` +
        `stop the other process (e.g. \`bun scripts/login-x.ts\`) before retrying`,
    );
    this.name = "XProfileLockedError";
    this.heldByPid = info.pid;
    this.file = info.file;
  }
}

function acquireXProfileLockSync(): void {
  acquirePidLockSync(X_PROFILE_LOCK_FILE, { errorClass: XProfileLockedError });
}

function releaseXProfileLockSync(): void {
  releasePidLockSync(X_PROFILE_LOCK_FILE);
}

/**
 * Acquire the persistent X context. Headed and headless cannot share a
 * profile dir at the same time, so we serialize and rotate.
 *
 * If a mode switch is requested while the existing context still has active
 * pages (refs > 0), throw `XContextBusyError` rather than tearing the context
 * down underneath an in-flight operation.
 */
export async function acquireXContext(opts: XContextOpts = {}): Promise<BrowserContext> {
  const wantHeadless = !opts.headed;
  const release = await lock();
  try {
    if (contextEntry && contextEntry.headless === wantHeadless) {
      contextEntry.refs += 1;
      return contextEntry.context;
    }
    if (contextEntry) {
      if (contextEntry.refs > 0) {
        throw new XContextBusyError(contextEntry.refs, contextEntry.headless);
      }
      await closeContextEntry(contextEntry);
      contextEntry = null;
      releaseXProfileLockSync();
    }
    await fs.mkdir(X_PROFILE_DIR, { recursive: true });
    // Throws XProfileLockedError if another process owns the profile dir.
    acquireXProfileLockSync();
    const launchArgs = wantHeadless ? LAUNCH_ARGS : [...LAUNCH_ARGS, "--start-maximized"];
    let context: Awaited<ReturnType<typeof chromiumExtra.launchPersistentContext>>;
    try {
      context = await chromiumExtra.launchPersistentContext(X_PROFILE_DIR, {
        headless: wantHeadless,
        viewport: VIEWPORT,
        userAgent: USER_AGENT,
        args: launchArgs,
        acceptDownloads: false,
        bypassCSP: false,
        locale: "en-US",
        timezoneId: "America/Los_Angeles",
      });
    } catch (launchErr) {
      releaseXProfileLockSync();
      throw launchErr;
    }
    contextEntry = { context, headless: wantHeadless, refs: 1 };
    context.on("close", () => {
      if (contextEntry?.context === context) contextEntry = null;
      releaseXProfileLockSync();
    });
    return context;
  } finally {
    release();
  }
}

export async function releaseXContext(): Promise<void> {
  if (!contextEntry) return;
  contextEntry.refs = Math.max(0, contextEntry.refs - 1);
}

export async function closeXContext(force = false): Promise<void> {
  const release = await lock();
  try {
    if (!contextEntry) return;
    if (contextEntry.refs > 0 && !force) {
      throw new XContextBusyError(contextEntry.refs, contextEntry.headless);
    }
    const entry = contextEntry;
    contextEntry = null;
    await closeContextEntry(entry);
    releaseXProfileLockSync();
  } finally {
    release();
  }
}

export function getXContextRefs(): { refs: number; headless: boolean } | null {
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
 * Run an async function with a fresh page on the persistent X context. Page is
 * closed automatically; context is kept warm for reuse.
 */
export async function withXPage<T>(
  fn: (page: Page) => Promise<T>,
  opts: XContextOpts = {},
): Promise<T> {
  const ctx = await acquireXContext(opts);
  let page: Page;
  try {
    page = await ctx.newPage();
  } catch (err) {
    await releaseXContext();
    throw err;
  }
  try {
    return await fn(page);
  } finally {
    try { await page.close(); } catch { /* swallow */ }
    await releaseXContext();
  }
}

export interface XLoginCheck {
  loggedIn: boolean;
  checkedAt: string;
  reason?: string;
}

/**
 * Check whether the persistent X profile has a valid session. Cheap to call.
 * Navigates to /home; if X redirects to /login or /i/flow/login the session
 * is dead.
 */
export async function checkLoggedInX(): Promise<XLoginCheck> {
  try {
    return await withXPage(async (page) => {
      page.setDefaultNavigationTimeout(20_000);
      const response = await page.goto(X_URLS.home, { waitUntil: "domcontentloaded" });
      const finalUrl = page.url();
      const status = response?.status() ?? 0;
      const onLogin = X_SELECTORS.loginRedirectPattern.test(finalUrl);
      const onHome = X_SELECTORS.homeUrlPattern.test(finalUrl);
      const loggedIn = onHome && status < 400 && !onLogin;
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

/** Returns true if the persistent profile dir exists at all. */
export async function isXProfileBootstrapped(): Promise<boolean> {
  try {
    const stat = await fs.stat(X_PROFILE_DIR);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/** Save a screenshot to the failures dir. Returns the path or null on failure. */
export async function saveFailureScreenshot(page: Page, label: string): Promise<string | null> {
  try {
    await fs.mkdir(X_FAILURE_DIR, { recursive: true });
    const safeLabel = label.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
    const path = join(X_FAILURE_DIR, `${Date.now()}-${safeLabel}.png`);
    await page.screenshot({ path, fullPage: false });
    return path;
  } catch {
    return null;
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
