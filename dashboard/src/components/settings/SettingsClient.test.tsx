/**
 * BUG_AUDIT #072 — Settings → Agents → "Run now" buttons could be
 * clicked concurrently. The `busy` state held only the running agent's
 * id, so the disabled prop only blocked THAT button; users could click
 * a different agent's Run button and start a parallel POST.
 *
 * Fix: refuse a second runFlow call when any flow is busy, and disable
 * every Run button (not just the running one) while a flow is in flight.
 */
import { test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, fireEvent, waitFor, act } from "@testing-library/react";

mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    refresh: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  }),
  usePathname: () => "/settings",
  useSearchParams: () => new URLSearchParams("tab=agents"),
}));

import { SettingsClient, type SettingsServerData } from "./SettingsClient";
import { ThemeProvider } from "@/lib/theme";

function renderSettings(data: SettingsServerData) {
  return render(
    <ThemeProvider>
      <SettingsClient data={data} />
    </ThemeProvider>,
  );
}

function makeData(): SettingsServerData {
  return {
    email: "j@x",
    workspaceLabel: "ws",
    workspacePath: "/tmp",
    hyperConnected: false,
    hyperDocs: 0,
    hyperLastSync: "—",
    channels: [],
    agents: [
      { id: "flow-a", name: "Flow A", desc: "d", lastRun: "—", enabled: true },
      { id: "flow-b", name: "Flow B", desc: "d", lastRun: "—", enabled: true },
    ],
    notifications: [],
    gateway: {
      url: "http://x",
      port: 1,
      bind: "127.0.0.1",
      auth: "off",
      plugins: 0,
      connected: false,
    },
    gbrain: { pages: 0, chunks: 0, embedded: 0, status: "ok", score: 1 },
    huddleClick: {
      mode: "coordinate-first",
      defaultMode: "coordinate-first",
      modes: ["coordinate-first", "accessibility-first"] as const,
      source: "default",
    },
    dashboardUrl: "http://x",
    launchctlOut: "",
    autoDeploy: {
      enabled: false,
      branch: "main",
      lastCommit: null,
      lastDeployedAt: null,
      lastBuildHash: null,
      lastBuildStatus: null,
      configPath: "/tmp/auto-deploy.json",
      defaults: { enabled: false, branch: "main" },
    } as unknown as SettingsServerData["autoDeploy"],
  };
}

const originalFetch = globalThis.fetch;
let flowPosts: string[] = [];
let resolveNext: ((response: Response) => void) | null = null;

beforeEach(() => {
  flowPosts = [];
  resolveNext = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith("/api/flows/") && init?.method === "POST") {
      flowPosts.push(url);
      return await new Promise<Response>((res) => {
        resolveNext = res;
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("SettingsClient blocks parallel agent flow runs (#072)", async () => {
  const { container } = renderSettings(makeData());
  // Find both Run now buttons.
  const runButtons = Array.from(container.querySelectorAll("button")).filter(
    (b) => /run now/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement[];
  expect(runButtons.length).toBeGreaterThanOrEqual(2);
  const [btnA, btnB] = runButtons;

  // Click Flow A first.
  await act(async () => {
    fireEvent.click(btnA);
    await new Promise((r) => setTimeout(r, 5));
  });
  await waitFor(() => {
    expect(flowPosts.length).toBe(1);
  });
  expect(flowPosts[0]).toContain("flow-a");

  // While Flow A is in flight, both buttons should be disabled.
  expect(btnB.disabled).toBe(true);
  // And clicking Flow B should NOT fire a second POST even if the
  // disabled prop hadn't repainted yet (synchronous runFlow guard).
  await act(async () => {
    fireEvent.click(btnB);
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(flowPosts.length).toBe(1);

  // Resolve Flow A and confirm Flow B now works.
  await act(async () => {
    resolveNext?.(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
  });
  // Re-query buttons (Run now / Running labels swap).
  const runButtons2 = Array.from(container.querySelectorAll("button")).filter(
    (b) => /run now/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement[];
  const btnB2 = runButtons2.find((b) =>
    b.previousElementSibling?.textContent?.toLowerCase().includes("flow b") ||
    /flow b/i.test(b.closest("[class]")?.textContent ?? ""),
  ) ?? runButtons2[1];
  await act(async () => {
    fireEvent.click(btnB2);
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(flowPosts.length).toBe(2);
  expect(flowPosts[1]).toContain("flow-b");
  await act(async () => {
    resolveNext?.(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
  });
});
