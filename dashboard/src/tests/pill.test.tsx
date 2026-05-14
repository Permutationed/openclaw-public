import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { Pill } from "../components/ui/Pill";

test("Pill ok variant has bg-ok, uppercase, font-mono", () => {
  const { container } = render(<Pill variant="ok">live</Pill>);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("bg-ok");
  expect(span.className).toContain("uppercase");
  expect(span.className).toContain("font-mono");
});

test("Pill default variant uses surface", () => {
  const { container } = render(<Pill>x</Pill>);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("bg-surface");
});

test("Pill warn / err / info / accent variants resolve", () => {
  const { container: w } = render(<Pill variant="warn">w</Pill>);
  const { container: e } = render(<Pill variant="err">e</Pill>);
  const { container: i } = render(<Pill variant="info">i</Pill>);
  const { container: a } = render(<Pill variant="accent">a</Pill>);
  expect(w.querySelector("span")!.className).toContain("bg-warn");
  expect(e.querySelector("span")!.className).toContain("bg-err");
  expect(i.querySelector("span")!.className).toContain("bg-info");
  expect(a.querySelector("span")!.className).toContain("bg-accent");
});

test("Pill has 2px ink border", () => {
  const { container } = render(<Pill>x</Pill>);
  const span = container.querySelector("span")!;
  expect(span.className).toContain("border-2");
  expect(span.className).toContain("border-ink");
});
