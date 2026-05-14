import { describe, expect, test } from "bun:test";
import { pickFirstVisible } from "../x/x-selectors";

describe("pickFirstVisible (BUG_AUDIT #081)", () => {
  test("returns the visible element when the first is hidden", () => {
    const els = [
      { id: "hidden", visible: false },
      { id: "visible", visible: true },
    ];
    expect(pickFirstVisible(els, (e) => e.visible)?.id).toBe("visible");
  });
  test("returns undefined when no element is visible", () => {
    expect(pickFirstVisible([{ id: "x", visible: false }], (e) => e.visible)).toBeUndefined();
  });
  test("returns first when multiple visible", () => {
    expect(pickFirstVisible([
      { id: "first", visible: true },
      { id: "second", visible: true },
    ], (e) => e.visible)?.id).toBe("first");
  });
});
