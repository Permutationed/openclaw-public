import { test, expect } from "bun:test";
import { render } from "@testing-library/react";
import { KeyboardHint } from "../components/ui/KeyboardHint";

test("KeyboardHint renders children unchanged with mono+xs+ink-mute", () => {
  const { container } = render(
    <KeyboardHint>
      Press <kbd>⌘</kbd>+<kbd>K</kbd>
    </KeyboardHint>,
  );
  const span = container.firstElementChild as HTMLElement;
  expect(span.tagName).toBe("SPAN");
  expect(span.className).toContain("font-mono");
  expect(span.className).toContain("text-xs");
  expect(span.className).toContain("text-ink-mute");
  const kbds = container.querySelectorAll("kbd");
  expect(kbds.length).toBe(2);
});

test("KeyboardHint with text-only children", () => {
  const { container } = render(<KeyboardHint>plain</KeyboardHint>);
  expect(container.textContent).toBe("plain");
});
