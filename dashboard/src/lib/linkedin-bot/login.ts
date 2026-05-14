import { acquireContext, releaseContext, closeContext, checkLoggedIn } from "@/lib/linkedin-bot/playwright-driver";
import type { BrowserContext, Page } from "playwright";
import { notify } from "@/lib/linkedin-bot/notify";

const LOGIN_TIMEOUT_MS = 30 * 60 * 1000;

export interface LoginStatus {
  state: "idle" | "awaiting" | "logged_in" | "failed";
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  loggedIn: boolean;
  lastCheckAt: string | null;
}

let status: LoginStatus = {
  state: "idle",
  startedAt: null,
  finishedAt: null,
  message: null,
  loggedIn: false,
  lastCheckAt: null,
};

let activeLogin: Promise<void> | null = null;

export function getLoginStatus(): LoginStatus {
  return { ...status };
}

/**
 * Refresh the loggedIn flag by hitting linkedin.com/feed in the persistent
 * context. Cheap to call.
 */
export async function refreshLoginStatus(): Promise<LoginStatus> {
  if (status.state === "awaiting") return getLoginStatus();
  const r = await checkLoggedIn();
  status = {
    ...status,
    loggedIn: r.loggedIn,
    lastCheckAt: r.checkedAt,
    message: r.loggedIn ? "session active" : (r.reason ?? null),
    state: r.loggedIn ? "logged_in" : status.state === "logged_in" ? "idle" : status.state,
  };
  return getLoginStatus();
}

export async function startLogin(): Promise<LoginStatus> {
  if (activeLogin) return getLoginStatus();
  const r = await checkLoggedIn();
  if (r.loggedIn) {
    status = {
      ...status,
      state: "logged_in",
      loggedIn: true,
      lastCheckAt: r.checkedAt,
      message: "already logged in",
      finishedAt: new Date().toISOString(),
    };
    return getLoginStatus();
  }

  status = {
    state: "awaiting",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    message: "Chromium opening — log into LinkedIn in the window. We'll detect /feed automatically.",
    loggedIn: false,
    lastCheckAt: status.lastCheckAt,
  };
  activeLogin = runLoginFlow().finally(() => {
    activeLogin = null;
  });
  return getLoginStatus();
}

async function runLoginFlow(): Promise<void> {
  // Tear down any cached headless context so we can reopen headed against the
  // same profile dir. Refuse if the context is currently in use — pinging a
  // headed Chromium under an in-flight drip would invalidate that op (#5).
  try {
    await closeContext(false);
  } catch (err) {
    status = {
      ...status,
      state: "failed",
      finishedAt: new Date().toISOString(),
      message: `cannot start login: ${(err as Error).message}. Stop the drip + inbox sweep first.`,
    };
    return;
  }
  let context;
  try {
    context = await acquireContext({ headed: true });
  } catch (err) {
    status = {
      ...status,
      state: "failed",
      finishedAt: new Date().toISOString(),
      message: `failed to launch Chromium: ${(err as Error).message}`,
    };
    return;
  }

  let page: Page;
  try {
    page = await context.newPage();
  } catch (err) {
    // previously returned without releasing the headed context
    // ref acquired above. Release it here so future mode switches don't
    // hit ContextBusyError until process restart.
    await releaseContext();
    try { await closeContext(true); } catch { /* swallow */ }
    status = {
      ...status,
      state: "failed",
      finishedAt: new Date().toISOString(),
      message: `failed to open page: ${(err as Error).message}`,
    };
    return;
  }

  try {
    await page.goto("https://www.linkedin.com/login", { waitUntil: "domcontentloaded" });
    // Poll for /feed while the user completes LinkedIn's own login flow.
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const url = page.url();
      if (/\/feed/i.test(url)) break;
      // Detect Chromium being closed by the user.
      if (page.isClosed()) break;
      await page.waitForTimeout(1000);
    }
    // BUG-A-38 (medium): if the user logs in successfully then closes the
    // Chromium window in the same 1s tick that just missed the /feed URL
    // check, page.isClosed()===true but Chromium async-flushes cookies on
    // graceful shutdown — hasLinkedInSessionCookie may return false even
    // though login succeeded. Give the cookie store a 3s grace window
    // before declaring failure so the post-shutdown flush has time to
    // settle.
    if (page.isClosed()) {
      let cookiePresent = await hasLinkedInSessionCookie(context);
      if (!cookiePresent) {
        await new Promise((r) => setTimeout(r, 3000));
        cookiePresent = await hasLinkedInSessionCookie(context);
      }
      if (cookiePresent) {
        // Treat as a successful login — fall through to the success branch.
        // (The success branch is below the timeout check, so update status
        // directly here and return.)
        status = {
          ...status,
          state: "logged_in",
          finishedAt: new Date().toISOString(),
          message: "logged in (detected via session cookie after window close)",
          loggedIn: true,
          lastCheckAt: new Date().toISOString(),
        };
        return;
      }
      status = {
        ...status,
        state: "failed",
        finishedAt: new Date().toISOString(),
        message: "user closed Chromium before reaching /feed",
        loggedIn: false,
      };
      void notify({
        kind: "login_timeout",
        title: "LinkedIn login canceled",
        body: "You closed the Chromium window before reaching /feed. Try again at /linkedin when ready.",
      });
      return;
    }
    if (!page.isClosed() && !/\/feed/i.test(page.url()) && !(await hasLinkedInSessionCookie(context))) {
      status = {
        ...status,
        state: "failed",
        finishedAt: new Date().toISOString(),
        message: "timed out waiting for /feed (30 min)",
        loggedIn: false,
      };
      void notify({
        kind: "login_timeout",
        title: "LinkedIn login timed out",
        body: "Login flow timed out after 30 minutes. If LinkedIn asked you for an SMS or email code, finish that, then click Sign in once at /linkedin.",
        urgent: true,
      });
      return;
    }
    // Give LinkedIn a moment to set any post-login cookies.
    await page.waitForTimeout(1500);
    status = {
      ...status,
      state: "logged_in",
      finishedAt: new Date().toISOString(),
      message: "logged in",
      loggedIn: true,
      lastCheckAt: new Date().toISOString(),
    };
    void notify({
      kind: "login_succeeded",
      title: "LinkedIn login successful",
      body: "You can now start a drip campaign at /linkedin.",
    });
  } catch (err) {
    status = {
      ...status,
      state: "failed",
      finishedAt: new Date().toISOString(),
      message: `error: ${(err as Error).message}`,
    };
  } finally {
    try { await page.close(); } catch { /* swallow */ }
    await releaseContext();
    // Close the headed context so future runs use headless. force=true is
    // safe here because we just released our own ref and the headed flow
    // is exclusive (no other op runs while login is active).
    try { await closeContext(true); } catch { /* swallow */ }
  }
}

async function hasLinkedInSessionCookie(context: BrowserContext): Promise<boolean> {
  try {
    const cookies = await context.cookies("https://www.linkedin.com");
    return cookies.some((cookie) => cookie.name === "li_at" && cookie.value.length > 0);
  } catch {
    return false;
  }
}

export async function logout(): Promise<LoginStatus> {
  await closeContext(true);
  status = {
    state: "idle",
    startedAt: null,
    finishedAt: null,
    message: "context closed; session intact in profile dir",
    loggedIn: false,
    lastCheckAt: null,
  };
  return getLoginStatus();
}
