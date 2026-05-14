import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { Button } from "../components/ui/primitives";

test("Button primary variant has bg-accent + shadow-brut + border-2", () => {
  const { container } = render(<Button variant="primary">go</Button>);
  const btn = container.querySelector("button")!;
  expect(btn.className).toContain("bg-accent");
  expect(btn.className).toContain("shadow-brut");
  expect(btn.className).toContain("border-2");
});

test("Button ghost variant has bg-surface", () => {
  const { container } = render(<Button variant="ghost">x</Button>);
  const btn = container.querySelector("button")!;
  expect(btn.className).toContain("bg-surface");
});

test("Button default variant renders without crashing", () => {
  const { container } = render(<Button>ok</Button>);
  expect(container.querySelector("button")).toBeTruthy();
});

test("Button danger variant uses err token", () => {
  const { container } = render(<Button variant="danger">del</Button>);
  const btn = container.querySelector("button")!;
  expect(btn.className).toContain("bg-err");
});

test("Button size sm vs lg differ", () => {
  const { container: csm } = render(<Button size="sm">s</Button>);
  const { container: clg } = render(<Button size="lg">l</Button>);
  expect(csm.querySelector("button")!.className).not.toBe(
    clg.querySelector("button")!.className,
  );
});
