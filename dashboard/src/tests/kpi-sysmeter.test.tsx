import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { KpiCard } from "../components/ui/KpiCard";
import { SysMeter } from "../components/ui/SysMeter";

test("KpiCard renders label, value, delta and uses text-ok for up trend", () => {
  const { getByText, container } = render(
    <KpiCard label="Replies" value="42" delta="+12%" trend="up" />,
  );
  expect(getByText("Replies")).toBeTruthy();
  expect(getByText("42")).toBeTruthy();
  // Delta value is shown with arrow prefix
  const deltaEl = container.querySelector("[data-kpi-delta]") as HTMLElement;
  expect(deltaEl).toBeTruthy();
  expect(deltaEl.className).toContain("text-ok");
  expect(deltaEl.textContent).toContain("+12%");
  expect(deltaEl.textContent).toContain("▲");
});

test("KpiCard down trend uses text-err and flat trend uses text-ink-mute", () => {
  const { container: down } = render(
    <KpiCard label="X" value="10" delta="-5%" trend="down" />,
  );
  const { container: flat } = render(
    <KpiCard label="X" value="10" delta="0%" trend="flat" />,
  );
  const downEl = down.querySelector("[data-kpi-delta]") as HTMLElement;
  expect(downEl.className).toContain("text-err");
  expect(downEl.textContent).toContain("▼");
  expect(
    (flat.querySelector("[data-kpi-delta]") as HTMLElement).className,
  ).toContain("text-ink-mute");
});

test("SysMeter clamps to [0,100], applies bg-err above 80", () => {
  const { container } = render(<SysMeter label="cpu" value={120} />);
  const fill = container.querySelector("[data-meter-fill]") as HTMLElement;
  expect(fill).toBeTruthy();
  expect(fill.style.width).toBe("100%");
  expect(fill.className).toContain("bg-err");
});

test("SysMeter warn band > 60", () => {
  const { container } = render(<SysMeter label="cpu" value={70} />);
  const fill = container.querySelector("[data-meter-fill]") as HTMLElement;
  expect(fill.className).toContain("bg-warn");
  expect(fill.style.width).toBe("70%");
});

test("SysMeter ok band when low", () => {
  const { container } = render(<SysMeter label="cpu" value={20} />);
  const fill = container.querySelector("[data-meter-fill]") as HTMLElement;
  expect(fill.className).toContain("bg-ok");
});

test("SysMeter clamps negatives to 0%", () => {
  const { container } = render(<SysMeter label="cpu" value={-5} />);
  const fill = container.querySelector("[data-meter-fill]") as HTMLElement;
  expect(fill.style.width).toBe("0%");
});
