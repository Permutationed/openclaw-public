import { test, expect, mock, afterEach } from "bun:test";
import { render, act } from "@testing-library/react";
import { CurrentOutgoingTab } from "@/components/channels/linkedin/CurrentOutgoingTab";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const FIXTURE = {
  counts: { pending: 1, accepted: 1, unknown: 0, withdrawn: 1 },
  pendingDigestSize: 0,
  lastPollAt: "2026-05-04T00:00:00.000Z",
  lastDigestAt: null,
  perTarget: {
    "https://www.linkedin.com/in/p1": {
      slug: "vc-april",
      name: "Pending One",
      profileUrl: "https://www.linkedin.com/in/p1",
      lastStatus: "pending" as const,
      firstSeenPendingAt: new Date(Date.now() - 22 * 86400000).toISOString(),
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/a1": {
      slug: "vc-april",
      name: "Accepted One",
      profileUrl: "https://www.linkedin.com/in/a1",
      lastStatus: "accepted" as const,
      acceptedAt: "2026-04-30T00:00:00.000Z",
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
    "https://www.linkedin.com/in/w1": {
      slug: "vc-april",
      name: "Withdrawn One",
      profileUrl: "https://www.linkedin.com/in/w1",
      lastStatus: "withdrawn" as const,
      lastSeenAt: "2026-05-04T00:00:00.000Z",
    },
  },
};

test("CurrentOutgoingTab fetches perTarget and renders three columns grouped by status", async () => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify(FIXTURE), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;

  const { container } = render(<CurrentOutgoingTab />);
  await act(async () => {
    await flush();
    await flush();
  });

  const html = container.innerHTML;
  expect(html).toContain("Pending");
  expect(html).toContain("Accepted");
  expect(html).toContain("Withdrawn");
  expect(html).toContain("Pending One");
  expect(html).toContain("Accepted One");
  expect(html).toContain("Withdrawn One");

  const cols = container.querySelectorAll("[data-column]");
  expect(cols.length).toBe(3);
});

test("CurrentOutgoingTab withdraw button POSTs to /api/linkedin/withdraw after confirm", async () => {
  const fetchMock = mock(async (url: unknown, _init?: unknown) => {
    if (typeof url === "string" && url.includes("/api/linkedin/withdraw")) {
      return new Response(
        JSON.stringify({ ok: true, dryRun: false, found: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(FIXTURE), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const realConfirm = window.confirm;
  window.confirm = () => true;

  try {
    const { container } = render(<CurrentOutgoingTab />);
    await act(async () => {
      await flush();
      await flush();
    });
    const withdrawBtn = container.querySelector(
      'button[data-action="withdraw"]',
    ) as HTMLButtonElement | null;
    expect(withdrawBtn).not.toBeNull();
    await act(async () => {
      withdrawBtn!.click();
      await flush();
      await flush();
    });
    const calls = fetchMock.mock.calls as unknown[][];
    const withdrawCall = calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("/api/linkedin/withdraw"),
    );
    expect(withdrawCall).toBeDefined();
    const init = withdrawCall![1] as { method?: string; body?: string };
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body ?? "{}");
    expect(body.profileUrl).toBe("https://www.linkedin.com/in/p1");
    expect(body.slug).toBe("vc-april");
  } finally {
    window.confirm = realConfirm;
  }
});

test("CurrentOutgoingTab requests ?include=perTarget", async () => {
  const fetchMock = mock(async () =>
    new Response(
      JSON.stringify({
        counts: { pending: 0, accepted: 0, unknown: 0, withdrawn: 0 },
        pendingDigestSize: 0,
        lastPollAt: null,
        lastDigestAt: null,
        perTarget: {},
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  render(<CurrentOutgoingTab />);
  await act(async () => {
    await flush();
  });

  expect(fetchMock).toHaveBeenCalled();
  const args = fetchMock.mock.calls[0] as unknown[];
  expect(String(args[0])).toContain("/api/linkedin/acceptance");
  expect(String(args[0])).toContain("include=perTarget");
});

// BUG_AUDIT #060: a reload() that resolves AFTER unmount must NOT setState
// on the dead component. Both the aliveRef guard and the per-request
// AbortController are exercised here — the unmount aborts the signal and
// the late JSON parse path bails before any setState call.
test("CurrentOutgoingTab reload after unmount: aborts in-flight signal and never throws", async () => {
  let capturedSignal: AbortSignal | null = null;
  let resolveFetch!: (response: Response) => void;
  const fetchMock = mock(async (_url: unknown, init?: { signal?: AbortSignal }) => {
    capturedSignal = init?.signal ?? null;
    return new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const r = render(<CurrentOutgoingTab />);
  await act(async () => {
    await flush();
  });
  expect(capturedSignal).not.toBeNull();
  expect(capturedSignal!.aborted).toBe(false);

  // Unmount BEFORE the fetch resolves. The component's effect cleanup must
  // abort the controller and flip aliveRef to false.
  r.unmount();
  expect(capturedSignal!.aborted).toBe(true);

  // Now resolve the late response. The reload's `await r.json()` path will
  // run on a dead component; aliveRef + reqGen guards must keep it silent.
  // Any throw here would fail the test (no try/catch around the resolve).
  await act(async () => {
    resolveFetch(
      new Response(
        JSON.stringify({
          counts: { pending: 0, accepted: 0, unknown: 0, withdrawn: 0 },
          pendingDigestSize: 0,
          lastPollAt: null,
          lastDigestAt: null,
          perTarget: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flush();
    await flush();
  });
});
