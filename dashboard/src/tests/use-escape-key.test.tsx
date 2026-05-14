import { test, expect, describe } from "bun:test";
import { render, act } from "@testing-library/react";
import { useEscapeKey } from "@/hooks/useEscapeKey";

function pressKey(key: string): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key }));
}

describe("useEscapeKey", () => {
  test("calls onEscape when Escape is pressed; ignores other keys", () => {
    let count = 0;
    function Probe() {
      useEscapeKey(() => {
        count += 1;
      });
      return null;
    }
    const r = render(<Probe />);
    act(() => {
      pressKey("a");
      pressKey("Enter");
      pressKey(" ");
    });
    expect(count).toBe(0);
    act(() => {
      pressKey("Escape");
    });
    expect(count).toBe(1);
    act(() => {
      pressKey("Escape");
    });
    expect(count).toBe(2);
    r.unmount();
  });

  test("does nothing when active=false", () => {
    let count = 0;
    function Probe() {
      useEscapeKey(
        () => {
          count += 1;
        },
        { active: false },
      );
      return null;
    }
    const r = render(<Probe />);
    act(() => {
      pressKey("Escape");
      pressKey("Escape");
    });
    expect(count).toBe(0);
    r.unmount();
  });

  test("cleans up the listener on unmount", () => {
    let count = 0;
    function Probe() {
      useEscapeKey(() => {
        count += 1;
      });
      return null;
    }
    const r = render(<Probe />);
    act(() => {
      pressKey("Escape");
    });
    expect(count).toBe(1);
    r.unmount();
    act(() => {
      pressKey("Escape");
      pressKey("Escape");
    });
    expect(count).toBe(1);
  });
});
