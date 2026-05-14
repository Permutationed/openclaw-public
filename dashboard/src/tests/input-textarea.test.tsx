import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { Input, Textarea } from "../components/ui/primitives";

test("Input has border-2, border-ink, focus:shadow-brut-acc", () => {
  const { container } = render(<Input placeholder="x" />);
  const el = container.querySelector("input")!;
  expect(el.className).toContain("border-2");
  expect(el.className).toContain("border-ink");
  expect(el.className).toContain("focus:shadow-brut-acc");
});

test("Input has bg-surface and px-3.5 py-2.5", () => {
  const { container } = render(<Input />);
  const el = container.querySelector("input")!;
  expect(el.className).toContain("bg-surface");
  expect(el.className).toContain("px-3.5");
  expect(el.className).toContain("py-2.5");
});

test("Textarea has border-2 + border-ink + focus:shadow-brut-acc", () => {
  const { container } = render(<Textarea />);
  const el = container.querySelector("textarea")!;
  expect(el.className).toContain("border-2");
  expect(el.className).toContain("border-ink");
  expect(el.className).toContain("focus:shadow-brut-acc");
});
