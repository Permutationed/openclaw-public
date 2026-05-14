import { test, expect, mock } from "bun:test";
import { render, fireEvent, act } from "@testing-library/react";
import { CampaignBuilder } from "./CampaignBuilder";
import type { NewCampaignInput } from "@/lib/email/campaigns";

const SAMPLE_CSV =
  "name,email,company\nSarah Lee,sarah@acme.vc,Acme Ventures\nCarlos Diaz,carlos@biotech.io,Biotech Co\n";

const noop = {
  onBack: () => {},
  onSubmit: async () => ({ slug: "test" }),
};

function fillField(
  container: HTMLElement,
  selector: string,
  value: string,
): HTMLInputElement | HTMLTextAreaElement {
  const el = container.querySelector(selector) as
    | HTMLInputElement
    | HTMLTextAreaElement;
  expect(el).toBeTruthy();
  fireEvent.change(el, { target: { value } });
  return el;
}

test("CampaignBuilder renders all form fields and back button", () => {
  const { container } = render(<CampaignBuilder {...noop} />);
  expect(container.querySelector('input[name="campaignName"]')).toBeTruthy();
  expect(container.querySelector('input[name="templateSubject"]')).toBeTruthy();
  expect(container.querySelector('textarea[name="templateBody"]')).toBeTruthy();
  expect(container.querySelector('textarea[name="audienceCsv"]')).toBeTruthy();
  expect(container.querySelector('select[name="fromAccount"]')).toBeTruthy();
  expect(
    container.querySelector('input[name="sendMode"][value="now"]'),
  ).toBeTruthy();
  expect(
    container.querySelector('input[name="sendMode"][value="scheduled"]'),
  ).toBeTruthy();
  // Back button text
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  expect(
    buttons.some((b) => /back to campaigns/i.test(b.textContent ?? "")),
  ).toBe(true);
});

test("CampaignBuilder default accounts dropdown has the expected pair", () => {
  const { container } = render(<CampaignBuilder {...noop} />);
  const opts = Array.from(
    container.querySelectorAll('select[name="fromAccount"] option'),
  ).map((o) => (o as HTMLOptionElement).value);
  expect(opts).toContain("owner@astraea.example");
  expect(opts).toContain("owner@astraea.example");
});

test("CampaignBuilder accepts custom accounts prop", () => {
  const { container } = render(
    <CampaignBuilder {...noop} accounts={["a@x.com", "b@x.com"]} />,
  );
  const opts = Array.from(
    container.querySelectorAll('select[name="fromAccount"] option'),
  ).map((o) => (o as HTMLOptionElement).value);
  expect(opts).toEqual(["a@x.com", "b@x.com"]);
});

test("CampaignBuilder save-draft button label updates with CSV row count", () => {
  const { container } = render(<CampaignBuilder {...noop} />);
  fillField(container, 'textarea[name="audienceCsv"]', SAMPLE_CSV);
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const startBtn = buttons.find((b) =>
    /save campaign draft/i.test(b.textContent ?? ""),
  );
  expect(startBtn).toBeTruthy();
  expect(startBtn?.textContent).toContain("2");
});

test("CampaignBuilder save-draft button starts at 0 emails when CSV blank", () => {
  const { container } = render(<CampaignBuilder {...noop} />);
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const startBtn = buttons.find((b) =>
    /save campaign draft/i.test(b.textContent ?? ""),
  );
  expect(startBtn?.textContent).toContain("0");
});

test("CampaignBuilder Back button calls onBack", () => {
  const onBack = mock(() => {});
  const { container } = render(
    <CampaignBuilder onBack={onBack} onSubmit={noop.onSubmit} />,
  );
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const btn = buttons.find((b) => /back to campaigns/i.test(b.textContent ?? ""));
  fireEvent.click(btn!);
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("CampaignBuilder submit calls onSubmit with NewCampaignInput shape (sendMode now)", async () => {
  const onSubmit = mock(async (_input: NewCampaignInput) => ({ slug: "yc" }));
  const onBack = mock(() => {});
  const { container } = render(
    <CampaignBuilder onSubmit={onSubmit} onBack={onBack} />,
  );
  fillField(container, 'input[name="campaignName"]', "YC W26 investors");
  fillField(container, 'input[name="templateSubject"]', "Hi {{name}}");
  fillField(
    container,
    'textarea[name="templateBody"]',
    "Hi {{name}}, quick note about {{company}}.",
  );
  fillField(container, 'textarea[name="audienceCsv"]', SAMPLE_CSV);

  const form = container.querySelector("form") as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });

  expect(onSubmit).toHaveBeenCalledTimes(1);
  const [arg] = onSubmit.mock.calls[0]!;
  expect(arg.name).toBe("YC W26 investors");
  expect(arg.fromAccount).toBe("owner@astraea.example");
  expect(arg.template).toEqual({
    subject: "Hi {{name}}",
    body: "Hi {{name}}, quick note about {{company}}.",
  });
  expect(arg.audience).toEqual({ kind: "csv", csvText: SAMPLE_CSV });
  expect(arg.sendMode).toEqual({ kind: "now" });
  // After success, parent navigates back via onBack
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("CampaignBuilder schedule mode populates sendMode = scheduled with ISO string", async () => {
  const onSubmit = mock(async (_input: NewCampaignInput) => ({ slug: "yc" }));
  const { container } = render(
    <CampaignBuilder onSubmit={onSubmit} onBack={() => {}} />,
  );
  fillField(container, 'input[name="campaignName"]', "Y");
  fillField(container, 'input[name="templateSubject"]', "S");
  fillField(container, 'textarea[name="templateBody"]', "B");
  fillField(container, 'textarea[name="audienceCsv"]', SAMPLE_CSV);

  // Toggle schedule radio
  const scheduledRadio = container.querySelector(
    'input[name="sendMode"][value="scheduled"]',
  ) as HTMLInputElement;
  fireEvent.click(scheduledRadio);
  // Fill datetime-local
  const dt = container.querySelector(
    'input[name="scheduledAt"]',
  ) as HTMLInputElement;
  expect(dt).toBeTruthy();
  fireEvent.change(dt, { target: { value: "2030-01-01T09:00" } });

  const form = container.querySelector("form") as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(onSubmit).toHaveBeenCalledTimes(1);
  const [arg] = onSubmit.mock.calls[0]!;
  expect(arg.sendMode.kind).toBe("scheduled");
  if (arg.sendMode.kind === "scheduled") {
    expect(typeof arg.sendMode.at).toBe("string");
    expect(arg.sendMode.at).toContain("2030");
  }
});

test("CampaignBuilder does NOT submit when name is empty", async () => {
  const onSubmit = mock(async (_input: NewCampaignInput) => ({ slug: "x" }));
  const { container } = render(
    <CampaignBuilder onSubmit={onSubmit} onBack={() => {}} />,
  );
  fillField(container, 'input[name="templateSubject"]', "S");
  fillField(container, 'textarea[name="templateBody"]', "B");
  fillField(container, 'textarea[name="audienceCsv"]', SAMPLE_CSV);
  const form = container.querySelector("form") as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(onSubmit).not.toHaveBeenCalled();
});

test("CampaignBuilder does NOT submit when CSV produces 0 rows", async () => {
  const onSubmit = mock(async (_input: NewCampaignInput) => ({ slug: "x" }));
  const { container } = render(
    <CampaignBuilder onSubmit={onSubmit} onBack={() => {}} />,
  );
  fillField(container, 'input[name="campaignName"]', "Y");
  fillField(container, 'input[name="templateSubject"]', "S");
  fillField(container, 'textarea[name="templateBody"]', "B");
  // No audience rows
  const form = container.querySelector("form") as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(onSubmit).not.toHaveBeenCalled();
});

test("CampaignBuilder save-draft button is disabled when validation fails", () => {
  const { container } = render(<CampaignBuilder {...noop} />);
  const buttons = Array.from(
    container.querySelectorAll("button"),
  ) as HTMLButtonElement[];
  const startBtn = buttons.find((b) =>
    /save campaign draft/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  expect(startBtn.disabled).toBe(true);
});

test("CampaignBuilder shows error from onSubmit failure and does NOT call onBack", async () => {
  const onSubmit = mock(async (_: NewCampaignInput) => {
    throw new Error("network bad");
  });
  const onBack = mock(() => {});
  const { container } = render(
    <CampaignBuilder onSubmit={onSubmit} onBack={onBack} />,
  );
  fillField(container, 'input[name="campaignName"]', "Y");
  fillField(container, 'input[name="templateSubject"]', "S");
  fillField(container, 'textarea[name="templateBody"]', "B");
  fillField(container, 'textarea[name="audienceCsv"]', SAMPLE_CSV);
  const form = container.querySelector("form") as HTMLFormElement;
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(onBack).not.toHaveBeenCalled();
  const alert = container.querySelector('[role="alert"]') as HTMLElement;
  expect(alert).toBeTruthy();
  expect(alert.textContent).toContain("network bad");
});
