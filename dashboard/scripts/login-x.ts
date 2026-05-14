#!/usr/bin/env bun
/**
 * One-shot headed login bootstrap for the browser X sender.
 *
 * Opens a Chromium window pointing at x.com/login. The user signs in
 * manually (incl. 2FA / passkey). The script polls for a redirect to /home
 * and exits 0 once the persistent profile dir at
 * `~/.openclaw/dashboard/playwright/x-profile` has a usable session.
 *
 * Usage:
 *   bun scripts/login-x.ts
 *
 * Notes:
 * - Uses the same persistent profile dir as the runtime sender, so this
 *   single bootstrap unlocks every future headless send.
 * - 5-minute timeout; the script exits 1 on timeout or window close.
 */

import { acquireXContext, releaseXContext, closeXContext, X_PROFILE_DIR } from "../src/lib/x/playwright-driver-x";
import { X_URLS, X_SELECTORS } from "../src/lib/x/x-selectors";

const TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 1000;

async function main(): Promise<void> {
  console.log(`[x:login] profile dir: ${X_PROFILE_DIR}`);
  console.log("[x:login] opening Chromium (headed) — sign into X.");

  // Tear down any cached headless context first; headed and headless can't
  // share a profile dir simultaneously.
  try {
    await closeXContext(false);
  } catch (err) {
    console.error(`[x:login] cannot start: ${(err as Error).message}`);
    console.error("[x:login] another X browser operation is in flight; stop the dashboard first.");
    process.exit(1);
  }

  let context;
  try {
    context = await acquireXContext({ headed: true });
  } catch (err) {
    console.error(`[x:login] failed to launch Chromium: ${(err as Error).message}`);
    process.exit(1);
  }

  let exitCode = 1;
  // Move newPage() into the try so a Chromium crash mid-creation still
  // runs the cleanup block (releaseXContext + closeXContext). Previously
  // a throw here left the X context held until the script timed out.
  let page: import("playwright").Page | undefined;
  try {
    page = await context.newPage();
    await page.goto(X_URLS.login, { waitUntil: "domcontentloaded" });
    console.log("[x:login] sign in (incl. 2FA / passkey). The window will close once we detect /home.");

    const deadline = Date.now() + TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (page.isClosed()) {
        console.error("[x:login] window closed before reaching /home");
        return;
      }
      const url = page.url();
      if (X_SELECTORS.homeUrlPattern.test(url) && !X_SELECTORS.loginRedirectPattern.test(url)) {
        // Give X a moment to set any post-login cookies / session storage.
        await page.waitForTimeout(2500);
        console.log(`[x:login] ✓ logged in (final url: ${url})`);
        console.log(`[x:login] profile saved at: ${X_PROFILE_DIR}`);
        exitCode = 0;
        return;
      }
      await page.waitForTimeout(POLL_MS);
    }
    console.error(`[x:login] timed out after ${TIMEOUT_MS / 1000}s waiting for /home`);
  } catch (err) {
    console.error(`[x:login] error: ${(err as Error).message}`);
  } finally {
    // Promise.allSettled gives both cleanup tasks a barrier; sequential await would let one throw skip the other.
    if (page) {
      try { await page.close(); } catch { /* swallow */ }
    }
    const results = await Promise.allSettled([releaseXContext(), closeXContext(true)]);
    for (const r of results) {
      if (r.status === "rejected") {
        console.error("[x:login] cleanup error:", r.reason instanceof Error ? r.reason.message : r.reason);
      }
    }
    process.exit(exitCode);
  }
}

main().catch((err) => {
  console.error("[x:login] fatal:", err);
  process.exit(1);
});
