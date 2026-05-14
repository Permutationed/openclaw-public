import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { DailyQuotaBadge } from "../components/linkedin/DailyQuotaBadge";

test("DailyQuotaBadge renders used/max with the connection-request label", () => {
  const { container } = render(<DailyQuotaBadge used={7} max={25} />);
  const span = container.querySelector("span")!;
  expect(span.textContent).toContain("daily quota");
  expect(span.textContent).toContain("7 / 25");
  expect(span.textContent).toContain("connection requests");
});

test("DailyQuotaBadge uses ink-soft and text-ink when below the daily max", () => {
  const { container } = render(<DailyQuotaBadge used={7} max={25} />);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("text-ink-soft");
  expect(span.className).not.toContain("text-err");
  expect(span.getAttribute("data-at-max")).toBe("false");
  // Number is rendered in <b> with text-ink (not error red).
  const num = container.querySelector("b")!;
  expect(num.className).toContain("text-ink");
  expect(num.className).not.toContain("text-err");
});

test("DailyQuotaBadge turns red (text-err) when used >= max", () => {
  const { container } = render(<DailyQuotaBadge used={25} max={25} />);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("text-err");
  expect(span.getAttribute("data-at-max")).toBe("true");
  const num = container.querySelector("b")!;
  expect(num.className).toContain("text-err");
});

test("DailyQuotaBadge also turns red when used exceeds max", () => {
  const { container } = render(<DailyQuotaBadge used={30} max={25} />);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("text-err");
  expect(span.getAttribute("data-at-max")).toBe("true");
});
