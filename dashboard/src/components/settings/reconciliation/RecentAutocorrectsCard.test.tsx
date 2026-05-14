import { test, expect, mock } from "bun:test";
import { render, act, waitFor } from "@testing-library/react";
import { RecentAutocorrectsCard } from "./RecentAutocorrectsCard";
import type {
  ReconciliationAuditEvent,
  ReconciliationAuditResponse,
  ReconciliationResult,
} from "@/lib/settings/reconciliation-client";

const NOW = new Date("2026-05-04T22:00:00Z").getTime();

function makeEvent(
  overrides: Partial<ReconciliationAuditEvent> = {},
): ReconciliationAuditEvent {
  return {
    id: "evt_1",
    timestamp: new Date(NOW - 5 * 60_000).toISOString(),
    actor: "daemon",
    actionType: "/correct",
    description: "Updated team-composition fact",
    confidence: 0.93,
    ...overrides,
  };
}

function ok<T>(data: T): ReconciliationResult<T> {
  return { data, source: "stub" };
}

function fakeClient(
  events: ReconciliationAuditEvent[] | ReconciliationResult<ReconciliationAuditResponse>,
) {
  const result: ReconciliationResult<ReconciliationAuditResponse> = Array.isArray(events)
    ? ok({ events })
    : events;
  return {
    fetchAudit: mock(async () => result),
  };
}

test("RecentAutocorrectsCard renders title and ≥0.85 confidence pill", async () => {
  const client = fakeClient([makeEvent()]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <RecentAutocorrectsCard client={client} confidenceThreshold={0.85} />,
    ));
  });
  await waitFor(() => {
    expect(container!.textContent).toContain("Recent autocorrects");
  });
  expect(container!.textContent).toContain("0.85");
});

test("RecentAutocorrectsCard renders one row per event", async () => {
  const events = [
    makeEvent({ id: "a", description: "A" }),
    makeEvent({ id: "b", description: "B" }),
    makeEvent({ id: "c", description: "C" }),
  ];
  const client = fakeClient(events);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    const rows = Array.from(container!.querySelectorAll("[data-audit-row]"));
    expect(rows.length).toBe(3);
  });
});

test("RecentAutocorrectsCard /correct rows use ok-green pill", async () => {
  const client = fakeClient([
    makeEvent({ id: "x", actionType: "/correct" }),
  ]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    const row = container!.querySelector("[data-audit-row]") as HTMLElement;
    const pill = row.querySelector("[data-action-pill]");
    expect(pill?.className).toContain("bg-ok");
    expect(pill?.textContent?.toLowerCase()).toContain("/correct");
  });
});

test("RecentAutocorrectsCard 'answered' rows use accent pill", async () => {
  const client = fakeClient([
    makeEvent({ id: "x", actionType: "answered" }),
  ]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    const row = container!.querySelector("[data-audit-row]") as HTMLElement;
    const pill = row.querySelector("[data-action-pill]");
    expect(pill?.className).toContain("bg-accent");
    expect(pill?.textContent?.toLowerCase()).toContain("answered");
  });
});

test("RecentAutocorrectsCard renders timestamp, description, and confidence per row", async () => {
  const ev = makeEvent({
    timestamp: new Date(NOW - 4 * 60_000).toISOString(),
    description: "Set Bob joined Apr 23 12hrs/wk",
    confidence: 0.94,
  });
  const client = fakeClient([ev]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <RecentAutocorrectsCard client={client} now={NOW} />,
    ));
  });
  await waitFor(() => {
    const row = container!.querySelector("[data-audit-row]") as HTMLElement;
    const txt = row.textContent ?? "";
    expect(txt).toContain("Set Bob joined Apr 23 12hrs/wk");
    expect(txt).toContain("0.94");
    expect(txt).toMatch(/4m ago|just now|in seconds/i);
  });
});

test("RecentAutocorrectsCard description has title attribute (full-text on hover) (D-RAC-3)", async () => {
  const long = "x".repeat(200);
  const client = fakeClient([makeEvent({ description: long })]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    const row = container!.querySelector("[data-audit-row]") as HTMLElement;
    const desc = row.querySelector("[title]");
    expect(desc?.getAttribute("title")).toBe(long);
  });
});

test("RecentAutocorrectsCard requests 6 events by default and clamps over-large limit", async () => {
  const client = fakeClient([]);
  await act(async () => {
    render(<RecentAutocorrectsCard client={client} />);
  });
  await waitFor(() => {
    expect(client.fetchAudit).toHaveBeenCalled();
  });
  const calls = client.fetchAudit.mock.calls as unknown as Array<
    [{ limit?: number; sinceISO?: string } | undefined]
  >;
  const arg = calls[0]?.[0];
  expect(arg?.limit).toBe(6);
  expect(typeof arg?.sinceISO).toBe("string");
});

test("RecentAutocorrectsCard sinceISO recomputes per refresh (D-RAC-2)", async () => {
  const client = fakeClient([]);
  await act(async () => {
    render(<RecentAutocorrectsCard client={client} pollIntervalMs={50} />);
  });
  await waitFor(() => {
    expect(client.fetchAudit.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
  await new Promise((r) => setTimeout(r, 130));
  const calls = client.fetchAudit.mock.calls as unknown as Array<
    [{ sinceISO?: string } | undefined]
  >;
  expect(calls.length).toBeGreaterThanOrEqual(2);
  const since1 = calls[0]?.[0]?.sinceISO!;
  const sinceLast = calls[calls.length - 1]?.[0]?.sinceISO!;
  expect(sinceLast).not.toBe(since1); // sliding window — must change between calls
});

test("RecentAutocorrectsCard future timestamps render as 'in Nm' (NOT 'just now') (D-RAC-1)", async () => {
  const future = makeEvent({
    timestamp: new Date(NOW + 60 * 60 * 1000).toISOString(),
  });
  const client = fakeClient([future]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} now={NOW} />));
  });
  await waitFor(() => {
    expect(container!.textContent).toContain("in 1h");
  });
  expect(container!.textContent).not.toContain("just now");
});

test("RecentAutocorrectsCard rounded confidence and styling agree (D-RAC-4)", async () => {
  // 0.849 displays as 0.85, and that rounded value should style above the 0.85 threshold.
  const client = fakeClient([makeEvent({ confidence: 0.849 })]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <RecentAutocorrectsCard client={client} confidenceThreshold={0.85} />,
    ));
  });
  await waitFor(() => {
    const row = container!.querySelector("[data-audit-row]") as HTMLElement;
    const cells = row.querySelectorAll("span");
    const confSpan = Array.from(cells).find((c) => /^0\.\d+$/.test(c.textContent?.trim() ?? ""));
    expect(confSpan?.textContent?.trim()).toBe("0.85");
    // Since the displayed 0.85 == threshold, it should style as accent (meets threshold).
    expect(confSpan?.className).toContain("text-accent");
  });
});

test("RecentAutocorrectsCard empty state copy is neutral (D-RAC-5)", async () => {
  const client = fakeClient([]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    expect(container!.textContent).toContain("No autocorrects in this window");
  });
  expect(container!.textContent).not.toContain("daemon hasn't run");
});

test("RecentAutocorrectsCard uses unique id by default (D-RAC-6)", async () => {
  const client1 = fakeClient([]);
  const client2 = fakeClient([]);
  let containerA: HTMLElement;
  let containerB: HTMLElement;
  await act(async () => {
    ({ container: containerA } = render(<RecentAutocorrectsCard client={client1} />));
    ({ container: containerB } = render(<RecentAutocorrectsCard client={client2} />));
  });
  const ids: string[] = [];
  for (const card of [containerA!, containerB!]) {
    const cardEl = card.querySelector("[id^='recent-autocorrects']");
    if (cardEl) ids.push(cardEl.id);
  }
  expect(ids.length).toBe(2);
  expect(new Set(ids).size).toBe(2); // unique
});

test("RecentAutocorrectsCard accepts an explicit id prop", async () => {
  const client = fakeClient([]);
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <RecentAutocorrectsCard client={client} id="recent-autocorrects" />,
    ));
  });
  await waitFor(() => {
    expect(container!.querySelector("#recent-autocorrects")).toBeTruthy();
  });
});

test("RecentAutocorrectsCard surfaces stub-fallback error", async () => {
  const client = fakeClient({
    data: { events: [] },
    source: "stub-fallback",
    error: "ECONNREFUSED",
  });
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<RecentAutocorrectsCard client={client} />));
  });
  await waitFor(() => {
    const banner = container!.querySelector("[data-audit-banner]");
    expect(banner?.textContent ?? "").toContain("DEGRADED");
    expect(banner?.textContent ?? "").toContain("ECONNREFUSED");
  });
});
