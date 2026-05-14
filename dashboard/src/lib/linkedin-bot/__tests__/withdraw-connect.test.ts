import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  withdrawConnect,
  __setWithdrawDriver,
  type WithdrawDriver,
} from "@/lib/linkedin-bot/connect-pw";
import { LI_URLS } from "@/lib/linkedin-bot/linkedin-selectors";

interface FakeLocator {
  count(): Promise<number>;
  click(opts?: unknown): Promise<void>;
  locator(selector: string): FakeLocator;
  first(): FakeLocator;
  // BUG-A-11 fix needs these.
  last?(): FakeLocator;
  isVisible?(opts?: unknown): Promise<boolean>;
}

function locatorOf(count: number, onClick?: () => void): FakeLocator {
  const self: FakeLocator = {
    count: async () => count,
    click: async () => {
      onClick?.();
    },
    locator: () => self,
    first: () => self,
    last: () => self,
    isVisible: async () => count > 0,
  };
  return self;
}

interface FakePageOpts {
  rowMatches: number;
  rowWithdrawClickable?: boolean;
  confirmClickable?: boolean;
  onRowWithdrawClick?: () => void;
  onConfirmClick?: () => void;
  onGoto?: (url: string) => void;
  /** Page URL after navigation. Defaults to the manage-invitations URL. */
  pageUrl?: string;
  /**
   * BUG-A-11: simulate the manage-invitations list state. Default "loaded"
   * means at least one /in/ anchor is present, so the wait resolves
   * immediately. "empty" surfaces the empty-state marker. "loading" never
   * resolves either signal — used to exercise the timeout path.
   */
  listState?: "loaded" | "empty" | "loading";
  /**
   * [BUG_AUDIT #030] After a successful confirm click the row should
   * disappear. Default true so legacy tests stay green; set false to
   * exercise the "row still present after click — failure" branch.
   */
  rowGoneAfterConfirm?: boolean;
}

/**
 * Build a self-similar FakeLocator that responds to `.locator(child)` by
 * routing back into the same selector resolver. This way every
 * `page.locator(...).locator(...).first().count()` chain converges on the
 * resolver below.
 */
function makeFakePage(opts: FakePageOpts) {
  const calls: { goto: string[] } = { goto: [] };
  const listState = opts.listState ?? "loaded";
  // [BUG_AUDIT #030] After a successful confirm click the row should
  // disappear from LinkedIn. Tests that exercise the "row removed"
  // verification path set `rowGoneAfterConfirm: true` so the post-click
  // re-query reports zero. Default to true for backwards compat with
  // existing tests that assumed ok:true after confirm click.
  const rowGoneAfterConfirm = opts.rowGoneAfterConfirm ?? true;
  let confirmClicked = false;

  function resolveSelector(sel: string): FakeLocator {
    // BUG-A-11: list-settled probes. These need to be matched BEFORE the
    // generic `a[href` branch since `main a[href*="/in/"]` starts with
    // `main`, not `a[href`.
    if (sel === 'main a[href*="/in/"]') {
      // "List loaded" probe: any /in/ anchor visible. With listState=loaded
      // we report rowMatches (so absent rows still register as loaded if
      // siblings exist; tests always set rowMatches >= 1 for "loaded").
      const count = listState === "loaded" ? Math.max(1, opts.rowMatches) : 0;
      return locatorOf(count);
    }
    if (sel.includes("No pending invitations")) {
      const count = listState === "empty" ? 1 : 0;
      return locatorOf(count);
    }
    if (sel.startsWith("a[href")) {
      // [BUG_AUDIT #030] Profile-anchor lookup. After confirm click,
      // report 0 if the test models the row as gone (verification path).
      const matchedCount =
        confirmClicked && rowGoneAfterConfirm ? 0 : opts.rowMatches;
      return makeRowLocator(matchedCount);
    }
    if (sel.startsWith("xpath=ancestor")) {
      // Walk to the row container — same row context.
      return makeRowLocator(opts.rowMatches);
    }
    if (sel.includes("dialog")) {
      // BUG-A-11 follow-up: returning the dialog scope. Subsequent
      // .locator(sel) calls on this dialog should match the CONFIRM button
      // (not the row-withdraw button), so make the chained .locator handle
      // confirm-button selectors regardless of whether they include "dialog".
      const clickable = opts.confirmClickable ?? true;
      // [BUG_AUDIT #030] Track confirm-click so the post-click re-query
      // can report the row as gone in the verification path.
      const confirm = locatorOf(clickable ? 1 : 0, () => {
        confirmClicked = true;
        opts.onConfirmClick?.();
      });
      const dialogScope: FakeLocator = {
        count: async () => 1,
        click: async () => {},
        first: () => dialogScope,
        last: () => dialogScope,
        // Inside dialog scope, "withdraw" selectors map to the confirm click,
        // not the row-withdraw click.
        locator: (next: string) =>
          next.toLowerCase().includes("withdraw") ? confirm : confirm,
      };
      return dialogScope;
    }
    if (sel.toLowerCase().includes("withdraw")) {
      const clickable =
        opts.rowMatches > 0 && (opts.rowWithdrawClickable ?? true);
      return locatorOf(clickable ? 1 : 0, opts.onRowWithdrawClick);
    }
    return locatorOf(0);
  }

  function makeRowLocator(count: number): FakeLocator {
    const self: FakeLocator = {
      count: async () => count,
      click: async () => {},
      locator: (s: string) => resolveSelector(s),
      first: () => self,
    };
    return self;
  }

  const page = {
    setDefaultNavigationTimeout: () => {},
    goto: async (url: string) => {
      calls.goto.push(url);
      opts.onGoto?.(url);
      return null;
    },
    url: () => opts.pageUrl ?? "https://www.linkedin.com/mypreferences/d/manage-invitations",
    locator: (sel: string) => resolveSelector(sel),
    // Required by BUG-A-11 fix: withdrawConnect now waits for the confirm
    // dialog to actually appear before searching for its Withdraw button.
    // [BUG_AUDIT #030] Also supports the post-click `state: "hidden"`
    // wait — return null to indicate the dialog became hidden.
    waitForSelector: async () => null,
    // [BUG_AUDIT #030] No-op timeout helper for the post-click settle.
    waitForTimeout: async () => {},
  };
  return { page, calls };
}

const realDriver = (async (
  fn: (page: unknown) => Promise<unknown>,
): Promise<unknown> => fn({} as never)) as unknown as WithdrawDriver;

beforeEach(() => {
  /* tests install their own driver */
});

afterEach(() => {
  __setWithdrawDriver(realDriver);
});

test("profileAnchorByVanity uses boundary-anchored matching (BUG-A-9)", async () => {
  const { profileAnchorByVanity } = await import(
    "@/lib/linkedin-bot/linkedin-selectors"
  );
  const sel = profileAnchorByVanity("john");
  expect(sel).toContain('a[href$="/in/john"]');
  expect(sel).toContain('a[href*="/in/john/"]');
  expect(sel).toContain('a[href*="/in/john?"]');
  expect(sel).toContain('a[href*="/in/john#"]');
  expect(sel).not.toContain('a[href*="/in/john"]'); // bare substring would match /in/john-smith
});

test("profileAnchorByVanity escapes CSS attribute special chars (BUG-A-10)", async () => {
  const { profileAnchorByVanity } = await import(
    "@/lib/linkedin-bot/linkedin-selectors"
  );
  const sel = profileAnchorByVanity('he"llo\\there');
  expect(sel).toContain('he\\"llo\\\\there');
});

test("connect flow uses a real click for custom-invite anchors", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(
    new URL("../connect-pw.ts", import.meta.url),
    "utf8",
  );
  const start = src.indexOf("async function clickProfileInviteAnchor");
  const end = src.indexOf("/* ────────────────────────── withdraw", start);
  const body = src.slice(start, end);
  expect(body).toContain('a[href*="/preload/custom-invite/"]');
  expect(body).toContain("await loc.click({ timeout: 3000 })");
  expect(body).not.toContain("target.click()");
});

test("withdrawConnect rejects malformed profileUrl with parse error", async () => {
  __setWithdrawDriver((async () => ({}) as never) as WithdrawDriver);
  const r = await withdrawConnect({ profileUrl: "not-a-url", dryRun: true });
  expect(r.ok).toBe(false);
  expect(r.found).toBe(false);
  expect(r.error).toContain("vanity");
});

test("withdrawConnect dry-run reports found:true when row exists, no clicks", async () => {
  let withdrawClicks = 0;
  let confirmClicks = 0;
  let gotoUrl = "";
  const fake = makeFakePage({
    rowMatches: 1,
    onRowWithdrawClick: () => {
      withdrawClicks += 1;
    },
    onConfirmClick: () => {
      confirmClicks += 1;
    },
    onGoto: (u) => {
      gotoUrl = u;
    },
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/samantha-reyes-clinops",
    dryRun: true,
  });
  expect(r.ok).toBe(true);
  expect(r.found).toBe(true);
  expect(r.dryRun).toBe(true);
  expect(withdrawClicks).toBe(0);
  expect(confirmClicks).toBe(0);
  expect(gotoUrl).toBe(LI_URLS.manageSentInvitations);
});

test("withdrawConnect dry-run reports found:false when row missing, ok:true", async () => {
  const fake = makeFakePage({ rowMatches: 0 });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/ghost-person",
    dryRun: true,
  });
  expect(r.ok).toBe(true);
  expect(r.found).toBe(false);
  expect(r.dryRun).toBe(true);
});

test("withdrawConnect real run clicks row Withdraw then confirm dialog Withdraw", async () => {
  let withdrawClicks = 0;
  let confirmClicks = 0;
  const fake = makeFakePage({
    rowMatches: 1,
    onRowWithdrawClick: () => {
      withdrawClicks += 1;
    },
    onConfirmClick: () => {
      confirmClicks += 1;
    },
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/samantha-reyes-clinops",
  });
  expect(r.ok).toBe(true);
  expect(r.found).toBe(true);
  expect(r.dryRun).toBe(false);
  expect(withdrawClicks).toBe(1);
  expect(confirmClicks).toBe(1);
});

test("withdrawConnect surfaces driver errors as { ok:false, error }", async () => {
  __setWithdrawDriver((async () => {
    throw new Error("playwright down");
  }) as unknown as WithdrawDriver);
  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/error-person",
  });
  expect(r.ok).toBe(false);
  expect(r.error).toContain("playwright down");
});

test("withdrawConnect (BUG-A-12) returns ok:false on login redirect, never found:false", async () => {
  let withdrawClicks = 0;
  const fake = makeFakePage({
    rowMatches: 0,
    pageUrl: "https://www.linkedin.com/login?session=expired",
    onRowWithdrawClick: () => {
      withdrawClicks += 1;
    },
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/locked-out",
  });
  expect(r.ok).toBe(false);
  expect(r.found).toBe(false);
  expect(r.error ?? "").toMatch(/login|auth/i);
  expect(withdrawClicks).toBe(0);
});

test("withdrawConnect (BUG-A-12) returns ok:false on authwall redirect", async () => {
  const fake = makeFakePage({
    rowMatches: 0,
    pageUrl: "https://www.linkedin.com/authwall?trk=…",
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/somebody",
  });
  expect(r.ok).toBe(false);
  expect(r.found).toBe(false);
  expect(r.error ?? "").toMatch(/login|auth/i);
});

test("withdrawConnect (BUG-A-12) returns ok:false on checkpoint redirect", async () => {
  const fake = makeFakePage({
    rowMatches: 0,
    pageUrl: "https://www.linkedin.com/checkpoint/lg/…",
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/somebody",
  });
  expect(r.ok).toBe(false);
  expect(r.found).toBe(false);
  expect(r.error ?? "").toMatch(/login|auth/i);
});

test("withdrawConnect (BUG-A-11) returns ok:false when invitation list never loads", async () => {
  let withdrawClicks = 0;
  const fake = makeFakePage({
    rowMatches: 0,
    listState: "loading",
    onRowWithdrawClick: () => {
      withdrawClicks += 1;
    },
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/somebody",
  });
  expect(r.ok).toBe(false);
  expect(r.found).toBe(false);
  expect(r.error ?? "").toMatch(/invitation list/i);
  expect(withdrawClicks).toBe(0);
}, 30_000);

test("withdrawConnect (BUG-A-11) returns ok:true found:false when empty state confirms no invites", async () => {
  const fake = makeFakePage({
    rowMatches: 0,
    listState: "empty",
  });
  __setWithdrawDriver(((async (fn: (page: unknown) => Promise<unknown>) =>
    fn(fake.page)) as unknown) as WithdrawDriver);

  const r = await withdrawConnect({
    profileUrl: "https://www.linkedin.com/in/ghost-person",
    dryRun: true,
  });
  expect(r.ok).toBe(true);
  expect(r.found).toBe(false);
  expect(r.dryRun).toBe(true);
});
