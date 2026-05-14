#!/usr/bin/env bun
/**
 * Manual selector-drift probe for the LinkedIn "manage invitations" page.
 *
 * What it does
 * ------------
 * Opens the persistent LinkedIn Playwright profile in HEADED mode (so you
 * can sign in if the session lapsed), navigates to
 *   https://www.linkedin.com/mypreferences/d/manage-invitations
 * and prints the structural selectors we rely on for `withdrawConnect()`:
 *   • the row container tag for each pending invite
 *   • the candidate "Withdraw" button(s) per row
 *   • the confirm dialog and its "Withdraw" button
 *
 * When to run
 * -----------
 * - Once before you trust the auto-withdraw sweep (Task 12) on a real
 *   account, to verify `LI_WITHDRAW_SELECTORS` still match.
 * - Whenever the sweep starts logging "row Withdraw button not found" or
 *   "confirm dialog Withdraw button not found".
 *
 * Output is raw HTML/aria snippets to stdout — paste into the linkedin
 * selectors module and update the candidate arrays.
 */

import { acquireContext, releaseContext } from "@/lib/linkedin-bot/playwright-driver";
import { LI_URLS } from "@/lib/linkedin-bot/linkedin-selectors";

async function main(): Promise<void> {
  const ctx = await acquireContext({ headed: true });
  const page = await ctx.newPage();
  try {
    page.setDefaultNavigationTimeout(45_000);
    console.log(`navigating to ${LI_URLS.manageSentInvitations} …`);
    await page.goto(LI_URLS.manageSentInvitations, {
      waitUntil: "domcontentloaded",
    });

    // Give the user a moment if a captcha / login wall is up.
    await page.waitForTimeout(4000);

    const snapshot = await page.evaluate(() => {
      function attrs(el: Element): string {
        const out: string[] = [];
        for (const a of Array.from(el.attributes)) {
          if (a.name === "class") continue;
          out.push(`${a.name}="${a.value.slice(0, 80)}"`);
        }
        return out.join(" ");
      }
      const rows = Array.from(
        document.querySelectorAll('a[href*="/in/"]'),
      ).slice(0, 5);
      const rowReports = rows.map((a) => {
        const li = a.closest("li") ?? a.closest("[role=listitem]");
        const tag = li ? li.tagName.toLowerCase() : "(no enclosing li)";
        const buttons = li
          ? Array.from(li.querySelectorAll("button")).slice(0, 6).map((b) => ({
              text: (b.textContent ?? "").trim().slice(0, 60),
              attrs: attrs(b),
            }))
          : [];
        return {
          href: (a as HTMLAnchorElement).href,
          rowTag: tag,
          buttons,
        };
      });
      return { rowReports };
    });

    console.log("first 5 invite rows:");
    console.log(JSON.stringify(snapshot, null, 2));

    console.log(
      "\nNext step: open one row's Withdraw button, then re-run with " +
        "the dialog visible to capture the confirm-dialog Withdraw button.",
    );
    console.log(
      "Update LI_WITHDRAW_SELECTORS in dashboard/src/lib/linkedin-bot/" +
        "linkedin-selectors.ts so the candidate arrays match.",
    );
  } finally {
    try {
      await page.close();
    } catch {
      /* swallow */
    }
    await releaseContext();
  }
}

main().catch((err) => {
  console.error("inspect failed:", err);
  process.exit(1);
});
