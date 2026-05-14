import { test, expect } from "bun:test";
import { render, act, waitFor } from "@testing-library/react";
import { ReconciliationPanel } from "./ReconciliationPanel";

test("ReconciliationPanel renders all 4 cards under their canonical titles", async () => {
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<ReconciliationPanel />));
  });
  // Card titles render asynchronously after data fetch (stub mode is sync-ish)
  await waitFor(() => {
    const txt = container!.textContent ?? "";
    expect(txt).toContain("Reconciliation daemon");
    expect(txt).toContain("Behavior");
    expect(txt).toContain("Connected sources");
    expect(txt).toContain("Recent autocorrects");
  });
});

test("ReconciliationPanel makes the audit card the scroll target for view-audit-log", async () => {
  let container: HTMLElement;
  await act(async () => {
    ({ container } = render(<ReconciliationPanel />));
  });
  await waitFor(() => {
    expect(container!.textContent).toContain("Recent autocorrects");
  });
  const audit = container!.querySelector("#recent-autocorrects");
  expect(audit).toBeTruthy();
});
