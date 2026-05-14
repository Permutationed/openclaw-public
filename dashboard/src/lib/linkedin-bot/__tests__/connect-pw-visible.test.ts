import { describe, expect, test } from "bun:test";
import { pickClickableButton } from "../connect-pw";

describe("pickClickableButton (BUG_AUDIT #080)", () => {
  test("returns the visible button when a hidden duplicate exists", () => {
    const buttons = [
      { id: "a", isVisible: () => false },
      { id: "b", isVisible: () => true },
    ];
    expect(pickClickableButton(buttons)?.id).toBe("b");
  });
  test("returns undefined when no button is visible", () => {
    expect(pickClickableButton([{ id: "x", isVisible: () => false }])).toBeUndefined();
  });
  test("returns first when multiple visible", () => {
    expect(
      pickClickableButton([
        { id: "first", isVisible: () => true },
        { id: "second", isVisible: () => true },
      ])?.id,
    ).toBe("first");
  });
  test("returns undefined for empty array", () => {
    expect(pickClickableButton([])).toBeUndefined();
  });
});
