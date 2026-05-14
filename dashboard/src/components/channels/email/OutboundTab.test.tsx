import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, fireEvent, act, waitFor } from "@testing-library/react";

// Self-contained next/navigation mock so this file passes standalone. Without
// this, running just `bun test OutboundTab.test.tsx` throws `useRouter()`
// invariant errors; the larger suite happens to bleed another file's
// mock.module into this one which masks the failure.
mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    refresh: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  }),
  usePathname: () => "/email",
  useSearchParams: () => new URLSearchParams(),
}));

import { OutboundTab } from "./OutboundTab";
import type { CampaignSummary } from "@/lib/email/campaigns";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface MockState {
  listStatus: number;
  listError?: string;
  campaigns: CampaignSummary[];
  createStatus: number;
  createResponse: { slug: string } | { error: string };
  slugStatus: number;
  slugResponse: unknown;
}

function makeCampaign(overrides: Partial<CampaignSummary> = {}): CampaignSummary {
  return {
    slug: "yc-w26-investors",
    name: "YC W26 investors",
    status: "active",
    createdAt: "2026-04-15T10:00:00.000Z",
    lastActivityAt: "2026-05-01T10:00:00.000Z",
    fromAccount: "owner@astraea.example",
    sent: 100,
    replied: 4,
    replyRatePct: 4.0,
    aiDescription: "AI desc here.",
    ...overrides,
  };
}

function makeFetchMock(state: MockState): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url === "/api/email/campaigns" && (!init || !init.method || init.method === "GET")) {
      if (state.listStatus !== 200) {
        return new Response(
          JSON.stringify({ error: state.listError ?? "list failed" }),
          {
            status: state.listStatus,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ campaigns: state.campaigns }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/email/campaigns" && init?.method === "POST") {
      return new Response(JSON.stringify(state.createResponse), {
        status: state.createStatus,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("/api/email/campaigns/") && init?.method === "POST") {
      return new Response(JSON.stringify(state.slugResponse ?? { ok: true }), {
        status: state.slugStatus,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}

const originalFetch = globalThis.fetch;
let state: MockState;
let fetchState: ReturnType<typeof makeFetchMock>;

beforeEach(() => {
  state = {
    listStatus: 200,
    campaigns: [makeCampaign()],
    createStatus: 200,
    createResponse: { slug: "new-camp" },
    slugStatus: 200,
    slugResponse: { ok: true },
  };
  fetchState = makeFetchMock(state);
  globalThis.fetch = fetchState.fn;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("OutboundTab fetches /api/email/campaigns on mount and renders the list", async () => {
  state.campaigns = [makeCampaign({ slug: "alpha", name: "Alpha campaign" })];
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("Alpha campaign");
  });
  const listCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/campaigns" && (!c.init?.method || c.init.method === "GET"),
  );
  expect(listCalls.length).toBeGreaterThanOrEqual(1);
});

test("OutboundTab clicking '+ Start new campaign' swaps to builder", async () => {
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("YC W26 investors");
  });
  const startBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /start new campaign/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  expect(startBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(startBtn);
  });
  await waitFor(() => {
    expect(container.querySelector('form[aria-label="Campaign builder"]')).toBeTruthy();
  });
  // List toolbar should not be visible.
  expect(container.querySelector("[data-toolbar]")).toBeNull();
});

test("OutboundTab clicking '← Back to campaigns' from builder swaps back to list", async () => {
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("YC W26 investors");
  });
  // Switch to builder.
  const startBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /start new campaign/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(startBtn);
  });
  await waitFor(() => {
    expect(container.querySelector('form[aria-label="Campaign builder"]')).toBeTruthy();
  });
  // Click back button.
  const backBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /back to campaigns/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  expect(backBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(backBtn);
  });
  await waitFor(() => {
    expect(container.querySelector("[data-toolbar]")).toBeTruthy();
  });
  expect(container.querySelector('form[aria-label="Campaign builder"]')).toBeNull();
});

test("OutboundTab submitting builder POSTs /api/email/campaigns, refreshes, swaps back to list", async () => {
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("YC W26 investors");
  });
  // Switch to builder.
  const startBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /start new campaign/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(startBtn);
  });
  await waitFor(() => {
    expect(container.querySelector('form[aria-label="Campaign builder"]')).toBeTruthy();
  });

  // Fill out the form.
  const nameInput = container.querySelector(
    'input[name="campaignName"]',
  ) as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "New camp" } });
  const subjInput = container.querySelector(
    'input[name="templateSubject"]',
  ) as HTMLInputElement;
  fireEvent.change(subjInput, { target: { value: "Hi {{name}}" } });
  const bodyInput = container.querySelector(
    'textarea[name="templateBody"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(bodyInput, { target: { value: "Hi there" } });
  const csvInput = container.querySelector(
    'textarea[name="audienceCsv"]',
  ) as HTMLTextAreaElement;
  fireEvent.change(csvInput, {
    target: {
      value:
        "name,email,company\nA,a@a.com,Acme\nB,b@b.com,Beta\n",
    },
  });

  // Update mock to reflect a refreshed list with the new campaign.
  state.campaigns = [
    makeCampaign(),
    makeCampaign({ slug: "new-camp", name: "New camp" }),
  ];

  const form = container.querySelector(
    'form[aria-label="Campaign builder"]',
  ) as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });

  // After submit, we should see the list again with the new campaign.
  await waitFor(() => {
    expect(container.querySelector("[data-toolbar]")).toBeTruthy();
  });
  await waitFor(() => {
    expect(container.textContent).toContain("New camp");
  });

  const postCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/campaigns" && c.init?.method === "POST",
  );
  expect(postCalls.length).toBe(1);
  const body = JSON.parse(postCalls[0]?.init?.body as string);
  expect(body.name).toBe("New camp");
  expect(body.audience.kind).toBe("csv");
  expect(body.sendMode).toEqual({ kind: "now" });

  // We should have at least one initial GET + a refresh GET after POST.
  const getCalls = fetchState.calls.filter(
    (c) =>
      c.url === "/api/email/campaigns" &&
      (!c.init?.method || c.init.method === "GET"),
  );
  expect(getCalls.length).toBeGreaterThanOrEqual(2);
});

test("OutboundTab pause toggle POSTs to /api/email/campaigns/[slug] and refreshes", async () => {
  state.campaigns = [
    makeCampaign({ slug: "alpha", name: "Alpha", status: "active" }),
  ];
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    expect(container.textContent).toContain("Alpha");
  });
  // Find the Pause button on the active card.
  const pauseBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    /^pause$/i.test(b.textContent?.trim() ?? ""),
  ) as HTMLButtonElement | undefined;
  expect(pauseBtn).toBeTruthy();
  await act(async () => {
    fireEvent.click(pauseBtn!);
  });
  await waitFor(() => {
    const slugCalls = fetchState.calls.filter(
      (c) =>
        c.url === "/api/email/campaigns/alpha" && c.init?.method === "POST",
    );
    expect(slugCalls.length).toBe(1);
  });
  const slugCalls = fetchState.calls.filter(
    (c) => c.url === "/api/email/campaigns/alpha" && c.init?.method === "POST",
  );
  const body = JSON.parse(slugCalls[0]?.init?.body as string);
  expect(body.action).toBe("pause");
  // Refresh should fire a second GET.
  await waitFor(() => {
    const getCalls = fetchState.calls.filter(
      (c) =>
        c.url === "/api/email/campaigns" &&
        (!c.init?.method || c.init.method === "GET"),
    );
    expect(getCalls.length).toBeGreaterThanOrEqual(2);
  });
});

test("OutboundTab failed initial fetch surfaces error in list", async () => {
  state.listStatus = 500;
  state.listError = "campaign store unavailable";
  state.campaigns = [];
  const { container } = render(<OutboundTab />);
  await waitFor(() => {
    const alert = container.querySelector('[role="alert"]') as HTMLElement | null;
    expect(alert).toBeTruthy();
  });
});
