import { test, expect, mock } from "bun:test";
import { render, fireEvent, act, waitFor, screen } from "@testing-library/react";
import { BehaviorCard } from "./BehaviorCard";
import type {
  ReconciliationResult,
  ReconciliationSettings,
} from "@/lib/settings/reconciliation-client";

function makeSettings(
  overrides: Partial<ReconciliationSettings> = {},
): ReconciliationSettings {
  return {
    enabled: true,
    cycleIntervalMinutes: 15,
    autoCorrectConfidenceThreshold: 0.85,
    maxAutoCorrectsPerCycle: 10,
    toggles: {
      autoRescanOnNewEmail: true,
      suggestReplyTimesFromCalendar: true,
      crossCheckEmailVsHyper: true,
      crossCheckGranolaVsHyper: true,
      autoAnswerHyperQuestions: true,
      updateHyperFromEmailFacts: true,
      updateHyperFromGranolaTranscripts: true,
    },
    ...overrides,
  };
}

function ok<T>(data: T): ReconciliationResult<T> {
  return { data, source: "stub" };
}

function fakeClient(
  overrides: Partial<{
    settings: ReconciliationSettings;
    save: (s: ReconciliationSettings) => Promise<ReconciliationResult<ReconciliationSettings>>;
  }> = {},
) {
  let current = overrides.settings ?? makeSettings();
  return {
    fetchSettings: mock(async () => ok(current)),
    saveSettings:
      overrides.save !== undefined
        ? mock(overrides.save)
        : mock(async (next: ReconciliationSettings) => {
            current = next;
            return ok(next);
          }),
  };
}

test("BehaviorCard renders the card title", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  await screen.findByText("Behavior");
});

test("BehaviorCard renders all 7 toggles with their human labels", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  await waitFor(() => {
    for (const lbl of [
      "Auto-rescan on new email",
      "Suggest reply times from Calendar",
      "Cross-check email vs Hyper",
      "Cross-check Granola vs Hyper",
      "Auto-answer Hyper questions",
      "Update Hyper from email facts",
      "Update Hyper from Granola transcripts",
    ]) {
      expect(document.body.textContent).toContain(lbl);
    }
  });
  const switches = Array.from(
    document.querySelectorAll('button[role="switch"]'),
  );
  expect(switches.length).toBe(7);
});

test("BehaviorCard renders the confidence threshold dropdown with 4 options", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const select = (await screen.findByRole("combobox", {
    name: /auto-correct confidence threshold/i,
  })) as HTMLSelectElement;
  const options = Array.from(select.querySelectorAll("option"));
  expect(options.length).toBe(4);
  const labels = options.map((o) => o.textContent ?? "");
  expect(labels.some((l) => /0\.85/.test(l))).toBe(true);
  expect(labels.some((l) => /0\.75/.test(l))).toBe(true);
  expect(labels.some((l) => /0\.95/.test(l))).toBe(true);
  expect(labels.some((l) => /manual review/i.test(l))).toBe(true);
});

test("BehaviorCard reflects loaded settings on each toggle (queried by accessible name)", async () => {
  const client = fakeClient({
    settings: makeSettings({
      toggles: {
        autoRescanOnNewEmail: false,
        suggestReplyTimesFromCalendar: true,
        crossCheckEmailVsHyper: true,
        crossCheckGranolaVsHyper: false,
        autoAnswerHyperQuestions: true,
        updateHyperFromEmailFacts: true,
        updateHyperFromGranolaTranscripts: false,
      },
    }),
  });
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  await waitFor(() => {
    expect(
      screen.getByRole("switch", { name: /Auto-rescan on new email/i })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      screen.getByRole("switch", { name: /Cross-check Granola vs Hyper/i })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      screen.getByRole("switch", { name: /Update Hyper from Granola transcripts/i })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      screen.getByRole("switch", { name: /Suggest reply times from Calendar/i })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });
});

test("BehaviorCard toggle click calls saveSettings with toggle flipped", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const sw = await screen.findByRole("switch", { name: /Cross-check Granola vs Hyper/i });
  await act(async () => {
    fireEvent.click(sw);
  });
  expect(client.saveSettings).toHaveBeenCalledTimes(1);
  const arg = client.saveSettings.mock.calls[0]?.[0] as ReconciliationSettings;
  expect(arg.toggles.crossCheckGranolaVsHyper).toBe(false);
});

test("BehaviorCard optimistic update — aria-checked flips immediately", async () => {
  const slowSave = (next: ReconciliationSettings) =>
    new Promise<ReconciliationResult<ReconciliationSettings>>((resolve) => {
      setTimeout(() => resolve(ok(next)), 100);
    });
  const client = fakeClient({ save: slowSave });
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const sw = await screen.findByRole("switch", { name: /Auto-rescan on new email/i });
  expect(sw.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(sw);
  });
  expect(sw.getAttribute("aria-checked")).toBe("false");
});

test("BehaviorCard rolls back to last-good when saveSettings rejects", async () => {
  const failSave = mock(async () => {
    throw new Error("network");
  });
  const client = fakeClient({ save: failSave });
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const sw = await screen.findByRole("switch", { name: /Auto-rescan on new email/i });
  expect(sw.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(sw);
    await new Promise((r) => setTimeout(r, 0));
  });
  await waitFor(() => {
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});

test("BehaviorCard reports save errors via onError with normalized message", async () => {
  const failSave = mock(async () => {
    throw "raw string failure";
  });
  const onError = mock(() => {});
  const client = fakeClient({ save: failSave });
  await act(async () => {
    render(<BehaviorCard client={client} onError={onError} />);
  });
  const sw = await screen.findByRole("switch", { name: /Auto-rescan on new email/i });
  await act(async () => {
    fireEvent.click(sw);
    await new Promise((r) => setTimeout(r, 0));
  });
  await waitFor(() => {
    expect(onError).toHaveBeenCalled();
  });
  const calls = onError.mock.calls as unknown as Array<[string]>;
  const msg = calls[0]?.[0] ?? "";
  expect(msg).toContain("raw string failure");
});

test("BehaviorCard threshold change calls saveSettings with new value", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const select = (await screen.findByRole("combobox", {
    name: /auto-correct confidence threshold/i,
  })) as HTMLSelectElement;
  await act(async () => {
    fireEvent.change(select, { target: { value: "0.95" } });
  });
  expect(client.saveSettings).toHaveBeenCalledTimes(1);
  const arg = client.saveSettings.mock.calls[0]?.[0] as ReconciliationSettings;
  expect(arg.autoCorrectConfidenceThreshold).toBe(0.95);
});

test("BehaviorCard 'Manual review' threshold maps to 1.0", async () => {
  const client = fakeClient();
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const select = (await screen.findByRole("combobox", {
    name: /auto-correct confidence threshold/i,
  })) as HTMLSelectElement;
  await act(async () => {
    fireEvent.change(select, { target: { value: "1" } });
  });
  expect(client.saveSettings).toHaveBeenCalledTimes(1);
  const arg = client.saveSettings.mock.calls[0]?.[0] as ReconciliationSettings;
  expect(arg.autoCorrectConfidenceThreshold).toBe(1);
});

test("BehaviorCard normalizes a non-option threshold to nearest supported value (D-BHV-5)", async () => {
  const client = fakeClient({
    settings: makeSettings({ autoCorrectConfidenceThreshold: 0.849999999 }),
  });
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const select = (await screen.findByRole("combobox", {
    name: /auto-correct confidence threshold/i,
  })) as HTMLSelectElement;
  // Even with a slightly-off stored value, the rendered <select value> snaps to 0.85
  expect(select.value).toBe("0.85");
});

test("BehaviorCard onSettingsChange fires after a successful save (D-PNL-2 enabler)", async () => {
  const client = fakeClient();
  const onSettingsChange = mock(() => {});
  await act(async () => {
    render(<BehaviorCard client={client} onSettingsChange={onSettingsChange} />);
  });
  // Initial load fires onSettingsChange once.
  await waitFor(() => expect(onSettingsChange).toHaveBeenCalled());
  const callsBefore = onSettingsChange.mock.calls.length;
  const select = (await screen.findByRole("combobox", {
    name: /auto-correct confidence threshold/i,
  })) as HTMLSelectElement;
  await act(async () => {
    fireEvent.change(select, { target: { value: "0.95" } });
  });
  await waitFor(() => {
    expect(onSettingsChange.mock.calls.length).toBeGreaterThan(callsBefore);
  });
  const calls = onSettingsChange.mock.calls as unknown as Array<[ReconciliationSettings]>;
  const lastCall = calls[calls.length - 1]?.[0];
  expect(lastCall?.autoCorrectConfidenceThreshold).toBe(0.95);
});

test("BehaviorCard disables ALL controls while a save is in flight (D-BHV-3)", async () => {
  const slowSave = (next: ReconciliationSettings) =>
    new Promise<ReconciliationResult<ReconciliationSettings>>((resolve) =>
      setTimeout(() => resolve(ok(next)), 80),
    );
  const client = fakeClient({ save: slowSave });
  await act(async () => {
    render(<BehaviorCard client={client} />);
  });
  const swA = await screen.findByRole("switch", { name: /Auto-rescan on new email/i });
  const swB = screen.getByRole("switch", { name: /Cross-check Granola vs Hyper/i });
  await act(async () => {
    fireEvent.click(swA);
  });
  // While save A is in flight, every other control is disabled
  expect((swB as HTMLButtonElement).disabled).toBe(true);
  await new Promise((r) => setTimeout(r, 100));
  await waitFor(() => {
    expect((swB as HTMLButtonElement).disabled).toBe(false);
  });
});
