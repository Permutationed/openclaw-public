// BUG_AUDIT #093 — Campaign "View" buttons must navigate to the campaign
// detail route instead of being silent no-ops.

import { describe, it, expect, afterEach, vi } from "vitest";
import { render, act, cleanup, fireEvent } from "@testing-library/react";
import { OutboundTab, __outboundTabNav } from "../OutboundTab";

const navSpy = vi.fn();
const ORIGINAL_NAV = __outboundTabNav.navigateTo;
const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  cleanup();
  navSpy.mockReset();
  __outboundTabNav.navigateTo = ORIGINAL_NAV;
  globalThis.fetch = ORIGINAL_FETCH;
});

function ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("OutboundTab — BUG_AUDIT #093", () => {
  it("clicking 'View thread tree' on an active campaign card navigates to /email/campaigns/<slug>", async () => {
    __outboundTabNav.navigateTo = navSpy;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith("/api/email/campaigns")) {
        return ok({
          campaigns: [
            {
              slug: "yc-w26",
              name: "YC W26",
              status: "active",
              fromAccount: "josh@x",
              createdAt: new Date().toISOString(),
              lastActivityAt: new Date().toISOString(),
              sent: 10,
              replied: 1,
              replyRatePct: 10,
              aiDescription: "outreach",
            },
          ],
        });
      }
      return ok({});
    }) as unknown as typeof fetch;

    await act(async () => {
      render(<OutboundTab />);
      await new Promise((r) => setTimeout(r, 20));
    });
    const viewBtn = Array.from(
      document.querySelectorAll("button"),
    ).find((b) => /view thread tree/i.test(b.textContent ?? ""));
    expect(viewBtn).toBeTruthy();
    fireEvent.click(viewBtn!);
    expect(navSpy).toHaveBeenCalledWith("/email/campaigns/yc-w26");
  });
});
