import { test, expect, mock } from "bun:test";
import { render, fireEvent, act, waitFor, screen } from "@testing-library/react";
import { ConnectedSourcesCard } from "./ConnectedSourcesCard";
import type {
  ReconciliationResult,
  ReconciliationSources,
} from "@/lib/settings/reconciliation-client";

function makeSources(
  overrides: Partial<ReconciliationSources> = {},
): ReconciliationSources {
  return {
    hyper: { ok: true, detail: "128 facts · 14 open Qs" },
    granola: { ok: true, detail: "312 transcripts indexed" },
    qwen: { ok: true, detail: "Lambda Labs · Qwen2.5-72B" },
    outlook: { ok: true, detail: "3 / 3 accounts" },
    calendar: { ok: true, detail: "primary calendar" },
    x: { ok: true, detail: "session 14h" },
    ...overrides,
  };
}

function ok<T>(data: T): ReconciliationResult<T> {
  return { data, source: "stub" };
}

function fakeClient(
  overrides: Partial<{
    sources: ReconciliationResult<ReconciliationSources> | ReconciliationSources;
  }> = {},
) {
  const raw = overrides.sources ?? makeSources();
  const result: ReconciliationResult<ReconciliationSources> =
    raw && "data" in (raw as object)
      ? (raw as ReconciliationResult<ReconciliationSources>)
      : ok(raw as ReconciliationSources);
  return {
    fetchSources: mock(async () => result),
  };
}

test("ConnectedSourcesCard renders header with title and 'Add MCP server' button", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await screen.findByText("Connected sources");
  await screen.findByRole("button", { name: /add mcp server/i });
});

test("ConnectedSourcesCard renders 6 source cells", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const cells = Array.from(document.querySelectorAll("[data-source-cell]"));
    expect(cells.length).toBe(6);
  });
});

test("ConnectedSourcesCard cells include all 6 source labels", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const txt = document.body.textContent ?? "";
    expect(txt).toContain("Hyper");
    expect(txt).toContain("Granola");
    expect(txt).toContain("Qwen");
    expect(txt).toContain("Outlook");
    expect(txt).toContain("Google Calendar");
    expect(txt).toContain("LinkedIn");
  });
});

test("ConnectedSourcesCard renders detail subline for each cell", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const txt = document.body.textContent ?? "";
    expect(txt).toContain("128 facts · 14 open Qs");
    expect(txt).toContain("312 transcripts indexed");
    expect(txt).toContain("Qwen2.5-72B");
    expect(txt).toContain("3 / 3 accounts");
    expect(txt).toContain("primary calendar");
    expect(txt).toContain("session 14h");
  });
});

test("ConnectedSourcesCard ok pill when source.ok=true", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const cell = document.querySelector("[data-source-cell='hyper']");
    expect(cell?.getAttribute("data-source-state")).toBe("ok");
    expect(cell?.querySelector("[data-status-pill]")?.textContent?.toLowerCase()).toContain("connected");
  });
});

test("ConnectedSourcesCard err pill when source.ok=false", async () => {
  const client = fakeClient({
    sources: makeSources({ granola: { ok: false, detail: "MCP unreachable" } }),
  });
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const cell = document.querySelector("[data-source-cell='granola']");
    expect(cell?.getAttribute("data-source-state")).toBe("offline");
    const pill = cell?.querySelector("[data-status-pill]");
    expect(pill?.textContent?.toLowerCase()).toContain("offline");
    expect(pill?.className).toContain("bg-err");
  });
});

test("ConnectedSourcesCard distinguishes loading from offline (D-CSC-2)", async () => {
  // Pending fetch — cells should be in 'loading' state, NOT 'offline'.
  let resolve!: (r: ReconciliationResult<ReconciliationSources>) => void;
  const pending = new Promise<ReconciliationResult<ReconciliationSources>>(
    (res) => (resolve = res),
  );
  const client = { fetchSources: mock(() => pending) };
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  // No waitFor — immediately, the cells should be loading
  const loadingCells = document.querySelectorAll("[data-source-state='loading']");
  expect(loadingCells.length).toBe(6);
  await act(async () => {
    resolve(ok(makeSources()));
  });
  await waitFor(() => {
    const stillLoading = document.querySelectorAll("[data-source-state='loading']");
    expect(stillLoading.length).toBe(0);
  });
});

test("ConnectedSourcesCard 'Add MCP server' click invokes onAddMcpServer when provided", async () => {
  const client = fakeClient();
  const onAddMcpServer = mock(() => {});
  await act(async () => {
    render(<ConnectedSourcesCard client={client} onAddMcpServer={onAddMcpServer} />);
  });
  const addBtn = await screen.findByRole("button", { name: /add mcp server/i });
  fireEvent.click(addBtn);
  expect(onAddMcpServer).toHaveBeenCalledTimes(1);
});

test("ConnectedSourcesCard fallback Add MCP server shows inline notice (NOT alert) (D-CSC-3)", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  const addBtn = await screen.findByRole("button", { name: /add mcp server/i });
  // Spy on alert; it must NOT be called.
  const realAlert = (globalThis as unknown as { alert?: typeof window.alert }).alert;
  let alertCalled = false;
  (globalThis as unknown as { alert?: typeof window.alert }).alert = () => {
    alertCalled = true;
  };
  try {
    await act(async () => {
      fireEvent.click(addBtn);
    });
    expect(alertCalled).toBe(false);
    await waitFor(() => {
      const banner = document.querySelector("[data-sources-banner]");
      expect(banner?.textContent ?? "").toMatch(/MCP server registration/i);
    });
  } finally {
    (globalThis as unknown as { alert?: typeof window.alert }).alert = realAlert;
  }
});

test("ConnectedSourcesCard surfaces stub-fallback as a degraded banner", async () => {
  const client = fakeClient({
    sources: { data: makeSources(), source: "stub-fallback", error: "ECONNREFUSED" },
  });
  await act(async () => {
    render(<ConnectedSourcesCard client={client} />);
  });
  await waitFor(() => {
    const banner = document.querySelector("[data-sources-banner]");
    expect(banner?.textContent ?? "").toContain("DEGRADED");
    expect(banner?.textContent ?? "").toContain("ECONNREFUSED");
  });
});
