import { test, expect, mock, afterEach } from "bun:test";
import { render, act, fireEvent } from "@testing-library/react";
import { AutoWithdrawDrawer } from "@/components/channels/linkedin/AutoWithdrawDrawer";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const SEED = {
  enabled: false,
  pendingDaysThreshold: 21,
  requireNoProfileActivityDays: 14,
  requireNoProfileViewedYou: false,
  sweepFrequencyHours: 6 as const,
  updatedAt: "2026-05-01T00:00:00.000Z",
};

test("AutoWithdrawDrawer hides when open=false", () => {
  const { container } = render(
    <AutoWithdrawDrawer open={false} onClose={() => {}} />,
  );
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

test("AutoWithdrawDrawer fetches rules on open and renders the form", async () => {
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ rules: SEED }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;

  const { container } = render(
    <AutoWithdrawDrawer open onClose={() => {}} />,
  );
  await act(async () => {
    await flush();
  });
  const html = container.innerHTML;
  expect(html).toContain("Auto-withdraw rules");
  expect(html).toContain("Pending threshold");
  expect(html).toContain("Require no profile activity");
  expect(html).toContain("Sweep cadence");
});

test("AutoWithdrawDrawer Save sends PUT with form values and calls onSaved", async () => {
  const fetchMock = mock(async (_url: unknown, init?: unknown) => {
    if (init && (init as { method?: string }).method === "PUT") {
      return new Response(
        JSON.stringify({
          rules: {
            ...SEED,
            enabled: true,
            pendingDaysThreshold: 30,
            updatedAt: "2026-05-04T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ rules: SEED }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  let saved: unknown;
  let closed = false;
  const { container } = render(
    <AutoWithdrawDrawer
      open
      initial={SEED}
      onClose={() => {
        closed = true;
      }}
      onSaved={(r) => {
        saved = r;
      }}
    />,
  );

  // Toggle enabled and bump threshold.
  const enableBox = container.querySelector(
    'input[type="checkbox"]',
  ) as HTMLInputElement;
  fireEvent.click(enableBox);
  const numberInput = container.querySelector(
    'input[type="number"]',
  ) as HTMLInputElement;
  fireEvent.change(numberInput, { target: { value: "30" } });

  const saveBtn = container.querySelector(
    'button[data-action="save-rules"]',
  ) as HTMLButtonElement;
  await act(async () => {
    saveBtn.click();
    await flush();
    await flush();
  });

  const putCall = (fetchMock.mock.calls as unknown[][]).find(
    (c) => (c[1] as { method?: string } | undefined)?.method === "PUT",
  );
  expect(putCall).toBeDefined();
  const init = putCall![1] as { body?: string };
  const body = JSON.parse(init.body ?? "{}");
  expect(body.enabled).toBe(true);
  expect(body.pendingDaysThreshold).toBe(30);
  // updatedAt is server-assigned; client should not send it.
  expect("updatedAt" in body).toBe(false);

  expect((saved as { enabled?: boolean })?.enabled).toBe(true);
  expect((saved as { pendingDaysThreshold?: number })?.pendingDaysThreshold).toBe(30);
  expect(closed).toBe(true);
});

// BUG_AUDIT #062: a failed open-time GET leaves an error banner. After
// the endpoint recovers and a subsequent open succeeds, the stale error
// must clear — both eagerly (before the new fetch starts) and on success.
test("AutoWithdrawDrawer clears stale error on next successful open", async () => {
  let attempt = 0;
  const fetchMock = mock(async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response("nope", { status: 500 });
    }
    return new Response(JSON.stringify({ rules: SEED }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  // First open — fetch fails, error banner appears.
  const { container, rerender } = render(
    <AutoWithdrawDrawer open onClose={() => {}} />,
  );
  await act(async () => {
    await flush();
  });
  expect(container.innerHTML).toContain("HTTP 500");

  // Close, then re-open — the second fetch succeeds. The stale "HTTP 500"
  // must NOT linger in the new render.
  rerender(<AutoWithdrawDrawer open={false} onClose={() => {}} />);
  rerender(<AutoWithdrawDrawer open onClose={() => {}} />);
  await act(async () => {
    await flush();
    await flush();
  });
  expect(container.innerHTML).not.toContain("HTTP 500");
  expect(attempt).toBe(2);
});

// BUG_AUDIT #061: Escape must close the drawer when open=true; must NOT
// fire onClose when the drawer is closed (active=false short-circuit).
test("AutoWithdrawDrawer Escape closes when open; ignored when closed", () => {
  let closed = 0;
  const { rerender } = render(
    <AutoWithdrawDrawer
      open={false}
      initial={SEED}
      onClose={() => {
        closed += 1;
      }}
    />,
  );
  // Drawer not open — Escape should be a no-op.
  fireEvent.keyDown(window, { key: "Escape" });
  expect(closed).toBe(0);

  rerender(
    <AutoWithdrawDrawer
      open
      initial={SEED}
      onClose={() => {
        closed += 1;
      }}
    />,
  );
  fireEvent.keyDown(window, { key: "Escape" });
  expect(closed).toBe(1);
  // Other keys ignored.
  fireEvent.keyDown(window, { key: "Enter" });
  fireEvent.keyDown(window, { key: " " });
  expect(closed).toBe(1);
});
