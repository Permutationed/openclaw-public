import { test, expect, beforeEach, afterEach } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import { ChannelPageShell } from "./ChannelPageShell";
import type {
  ChannelStaticInfo,
  InboxAdapter,
  PacerView,
} from "./types";

// Stub InboxAdapter — the M9 pacer test only needs the shell to render
// without crashing on its inbox/queue/worker fetches.
const inboxStub: InboxAdapter = {
  list: async () => [],
  getThread: async () => null,
  reply: async () => ({ ok: true }),
};

const info: ChannelStaticInfo = {
  channel: "linkedin",
  label: "LinkedIn",
  connectionLabel: "linkedin · stub",
  connected: true,
  inboxHeading: "Inbox",
  outboundHeading: "Outbound",
};

function pacerOk(burstTotal = 5, burstWindowMinutes = 30): PacerView {
  return {
    enabled: true,
    burstTotal,
    burstWindowMinutes,
    quietHoursLocal: "22-7",
    source: { kind: "csv" },
  };
}

interface FetchScript {
  pacerResponse?: () => Promise<PacerView | null> | PacerView | null;
  patchResponse?: (
    body: unknown,
  ) => Promise<{ status: number; pacer?: PacerView; error?: string }>;
  // The order of PATCH responses to deliver (queue) — controls staleness.
  patchQueue?: Array<{
    delayMs: number;
    pacer?: PacerView;
    error?: string;
    status?: number;
  }>;
  patches: Array<{ url: string; body: unknown }>;
}

function makeFetch(script: FetchScript): typeof fetch {
  let patchIdx = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.includes("/pacer") && method === "GET") {
      const p = script.pacerResponse ? await script.pacerResponse() : pacerOk();
      return new Response(JSON.stringify({ pacer: p }), { status: 200 });
    }
    if (url.includes("/pacer") && method === "PATCH") {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      script.patches.push({ url, body });
      const queued = script.patchQueue?.[patchIdx++];
      if (queued) {
        await new Promise((resolve) => setTimeout(resolve, queued.delayMs));
        const status = queued.status ?? 200;
        return new Response(
          JSON.stringify({ pacer: queued.pacer, error: queued.error }),
          { status },
        );
      }
      // Default: echo back the request with pacer = body (ack)
      return new Response(JSON.stringify({ pacer: pacerOk() }), { status: 200 });
    }
    if (url.includes("/queue")) {
      return new Response(JSON.stringify({ queue: [], sent: [] }), { status: 200 });
    }
    if (url.includes("/worker/status")) {
      return new Response(
        JSON.stringify({ worker: { running: false, totalSent: 0, totalErrors: 0 } }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  // jest-dom is not registered for these bun tests; we don't need it.
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test(
  "M9: PacerControls — slow stale PATCH response does not revert a newer dirty edit",
  async () => {
    const script: FetchScript = {
      pacerResponse: () => pacerOk(5, 30),
      // First PATCH (for value 9) takes 600ms to come back.
      // Second PATCH (for value 99) is fast — comes back in 20ms.
      // Stale response from first should NOT overwrite the user's still-
      // dirty input that has the newer "99".
      patchQueue: [
        { delayMs: 600, pacer: pacerOk(9, 30) }, // stale, slow
        { delayMs: 20, pacer: pacerOk(99, 30) }, // newer, fast
      ],
      patches: [],
    };
    globalThis.fetch = makeFetch(script);
    const { container } = render(
      <ChannelPageShell info={info} inbox={inboxStub} />,
    );
    // Wait for pacer to load.
    let inputs: HTMLInputElement[] = [];
    await waitFor(() => {
      inputs = Array.from(
        container.querySelectorAll('input[type="number"]'),
      ) as HTMLInputElement[];
      expect(inputs.length).toBeGreaterThanOrEqual(1);
      expect(inputs[0].value).toBe("5");
    });

    // Type "9" — this schedules a PATCH on a 400ms debounce.
    await act(async () => {
      fireEvent.change(inputs[0], { target: { value: "9" } });
    });
    // Let the first debounce fire (PATCH 1 in flight, slow response).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    // Now type "99" — schedules PATCH 2; user is still actively editing.
    await act(async () => {
      fireEvent.change(inputs[0], { target: { value: "99" } });
    });
    // Let second debounce fire and its fast response come back.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 500));
    });
    // Now wait long enough for the SLOW PATCH 1 response to land — at
    // this point dirtyFieldsRef has already been cleared (the second
    // PATCH fired), so the stale echo would otherwise reset the local
    // state. The parent's seq guard would catch this in patchPacer, but
    // even if it didn't, dirtyFieldsRef provides a defense in depth.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });

    const after = container.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    // Verify both patches went out, in order.
    expect(script.patches.length).toBe(2);
    expect((script.patches[0].body as { burstTotal: number }).burstTotal).toBe(9);
    expect((script.patches[1].body as { burstTotal: number }).burstTotal).toBe(99);
    // The visible input should reflect the user's latest edit (99), not
    // the stale server echo (9).
    expect(after.value).toBe("99");
  },
);

test(
  "BUG_AUDIT #016: toggleAutosend — double-click only fires one POST and disables the button while in flight",
  async () => {
    // Pacer starts with enabled=false so the button reads "Start auto-send"
    // and a click POSTs to /worker/start. We hold the response with a
    // manual resolver so the test can observe the in-flight window.
    const pacerOff: PacerView = {
      enabled: false,
      burstTotal: 5,
      burstWindowMinutes: 30,
      quietHoursLocal: "22-7",
      source: { kind: "csv" },
    };
    let startCalls = 0;
    let resolveStart: ((value: Response) => void) | null = null;
    const startPromise = new Promise<Response>((resolve) => {
      resolveStart = resolve;
    });

    const customFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/pacer") && method === "GET") {
        return new Response(JSON.stringify({ pacer: pacerOff }), { status: 200 });
      }
      if (url.includes("/worker/start") && method === "POST") {
        startCalls += 1;
        // Return the pending promise — only resolves when the test allows.
        return startPromise;
      }
      if (url.includes("/queue")) {
        return new Response(JSON.stringify({ queue: [], sent: [] }), {
          status: 200,
        });
      }
      if (url.includes("/worker/status")) {
        return new Response(
          JSON.stringify({
            worker: { running: false, totalSent: 0, totalErrors: 0 },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    globalThis.fetch = customFetch;

    const { findByText, container } = render(
      <ChannelPageShell info={info} inbox={inboxStub} />,
    );

    // Wait until the Start auto-send button is rendered (pacer loaded).
    const button = (await findByText("Start auto-send")) as HTMLButtonElement;

    // Double-click in quick succession (synchronously, same tick).
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    // The synchronous guard should have dropped click #2 immediately:
    // exactly one POST should have fired.
    expect(startCalls).toBe(1);

    // While the in-flight POST has not resolved, the button must be
    // disabled so the user can't fire it again with another click.
    const liveButton = Array.from(container.querySelectorAll("button")).find(
      (b) =>
        b.textContent === "Start auto-send" ||
        b.textContent === "Pause auto-send",
    ) as HTMLButtonElement;
    expect(liveButton).toBeTruthy();
    expect(liveButton.disabled).toBe(true);

    // Resolve the start POST so the finally block runs and cleanup happens.
    await act(async () => {
      resolveStart!(
        new Response(
          JSON.stringify({
            worker: { running: true, totalSent: 0, totalErrors: 0 },
          }),
          { status: 200 },
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // After resolution, button is re-enabled and still only one POST.
    expect(startCalls).toBe(1);
  },
);

test("M9: PacerControls — server echo while user is mid-typing is suppressed by dirty guard", async () => {
  // This test exercises the dirty-fields guard directly — it forces the
  // PacerControls useEffect to receive a stale pacer prop while a local
  // input is dirty. Without the dirty-fields ref, the local input would
  // be re-synced from the prop and the user's edit would vanish.
  const script: FetchScript = {
    pacerResponse: () => pacerOk(5, 30),
    // Echo back stale data (burstTotal: 1) for any PATCH so we can verify
    // the dirty guard wins over the server echo.
    patchQueue: [{ delayMs: 50, pacer: pacerOk(1, 30) }],
    patches: [],
  };
  globalThis.fetch = makeFetch(script);
  const { container } = render(
    <ChannelPageShell info={info} inbox={inboxStub} />,
  );
  let input!: HTMLInputElement;
  await waitFor(() => {
    input = container.querySelector(
      'input[type="number"]',
    ) as HTMLInputElement;
    expect(input.value).toBe("5");
  });

  // Type the new value; debounce fires the PATCH at +400ms.
  await act(async () => {
    fireEvent.change(input, { target: { value: "42" } });
  });
  // Trigger PATCH (debounce), then receive the stale echo.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 600));
  });
  // Even though the server echoed back a different value, the user's
  // input should remain on whatever they last typed.
  expect(input.value).toBe("42");
});

