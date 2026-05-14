import { withPage } from "@/lib/linkedin-bot/playwright-driver";
import { probeForCooldown, setCooldown } from "@/lib/linkedin-bot/cooldown";

export interface ScrapeCooldown {
  reason: string;
  detail: string;
  durationMs?: number;
}

export interface ProfileScrapeResult {
  ok: boolean;
  /** Visible page text, trimmed to 8KB. Empty on failure. */
  text: string;
  cooldown?: ScrapeCooldown;
  note: string;
}

/**
 * Minimal Playwright Page surface used by the scraper. Lets tests inject a
 * fake without depending on the real Playwright type. The runtime export
 * `scrapeProfileText` opens a real `withPage` and forwards to this.
 */
export interface ScrapePage {
  url(): string;
  setDefaultNavigationTimeout(ms: number): void;
  goto(url: string, opts?: { waitUntil?: "domcontentloaded" | "load" }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(sel: string, opts?: { timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  locator(sel: string): { innerText(): Promise<string> };
}

const NAV_TIMEOUT_MS = 25_000;
const MAIN_WAIT_MS = 6_000;
const MAX_TEXT_BYTES = 8192;

/**
 * Inner function — works against any object matching the `ScrapePage`
 * surface. Used directly by tests; production callers go through
 * `scrapeProfileText` which opens a real `withPage`.
 */
export async function scrapeProfileWithPage(
  page: ScrapePage,
  profileUrl: string,
): Promise<ProfileScrapeResult> {
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  try {
    await page.goto(profileUrl, { waitUntil: "domcontentloaded" });
  } catch (err) {
    return { ok: false, text: "", note: `goto failed: ${(err as Error).message}` };
  }
  await page.waitForTimeout(800);
  const probe = await probeForCooldown(page as unknown as import("playwright").Page);
  if (probe) {
    return {
      ok: false,
      text: "",
      cooldown: { reason: probe.reason, detail: probe.detail, durationMs: probe.durationMs },
      note: `cooldown:${probe.reason}`,
    };
  }
  if (/\/login|\/uas|\/authwall/i.test(page.url())) {
    return {
      ok: false,
      text: "",
      cooldown: { reason: "checkpoint", detail: `redirected to ${page.url()}` },
      note: "not logged in",
    };
  }
  try {
    await page.waitForSelector("main", { timeout: MAIN_WAIT_MS });
  } catch {
    // Fall through — try to grab whatever's there.
  }
  let text = "";
  try {
    text = (await page.locator("main").innerText()) ?? "";
  } catch (err) {
    return { ok: false, text: "", note: `read failed: ${(err as Error).message}` };
  }
  const trimmed = text.trim().slice(0, MAX_TEXT_BYTES);
  if (!trimmed) {
    return { ok: false, text: "", note: "empty profile text" };
  }
  return { ok: true, text: trimmed, note: "ok" };
}

/**
 * Production entry point. Opens a Playwright page against the persistent
 * LinkedIn context and scrapes `profileUrl`. Persists the cooldown via
 * `setCooldown` if one is detected so other LinkedIn ops also pause.
 */
export async function scrapeProfileText(profileUrl: string): Promise<ProfileScrapeResult> {
  const result = await withPage(async (page) => {
    return await scrapeProfileWithPage(page as unknown as ScrapePage, profileUrl);
  });
  if (result.cooldown) {
    await setCooldown(result.cooldown.reason as Parameters<typeof setCooldown>[0], {
      detail: result.cooldown.detail,
      durationMs: result.cooldown.durationMs,
    }).catch(() => undefined);
  }
  return result;
}
