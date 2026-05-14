import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const COMPOSE_SRC = readFileSync(
  join(process.cwd(), "src/lib/channels/x-browser.ts"),
  "utf8",
);
const DELETE_SRC = readFileSync(
  join(process.cwd(), "src/lib/channels/x-browser-delete.ts"),
  "utf8",
);
const SELECTORS_SRC = readFileSync(
  join(process.cwd(), "src/lib/x/x-selectors.ts"),
  "utf8",
);

describe("BUG_AUDIT #120: x-browser compose clears restored draft before typing", () => {
  test("Cmd/Ctrl+A + Backspace pattern is present", () => {
    expect(COMPOSE_SRC).toMatch(/Meta\+A.*Control\+A|Control\+A.*Meta\+A/);
    expect(COMPOSE_SRC).toMatch(/Backspace/);
  });

  test("verifies editor is empty before typing the new payload", () => {
    expect(COMPOSE_SRC).toMatch(/innerText/);
    expect(COMPOSE_SRC).toMatch(/compose editor still contains text/);
  });

  test("clear failure bails with a saveFailureScreenshot + error", () => {
    expect(COMPOSE_SRC).toMatch(/compose_not_cleared/);
    expect(COMPOSE_SRC).toMatch(/compose_clear_threw/);
  });
});

describe("BUG_AUDIT #121: x-browser-delete verifies deletion before reporting ok", () => {
  test("post-confirm navigates back to canonical URL and probes deleted markers", () => {
    expect(DELETE_SRC).toMatch(/page\.goto\(target\.url/);
    expect(DELETE_SRC).toMatch(/deletedSignals/);
    expect(DELETE_SRC).toMatch(/this post was deleted/);
  });

  test("falls back to checking whether the article element is still visible", () => {
    expect(DELETE_SRC).toMatch(/articleStillThere/);
    expect(DELETE_SRC).toMatch(/delete_not_verified/);
  });

  test("verification throw is surfaced as ok:false", () => {
    expect(DELETE_SRC).toMatch(/delete_verify_threw/);
    expect(DELETE_SRC).toMatch(/delete verification failed/);
  });
});

describe("BUG_AUDIT #143: firstMatching probes isVisible when available", () => {
  test("firstMatching checks isVisible() and skips invisible matches", () => {
    expect(SELECTORS_SRC).toMatch(/maybeVisible/);
    expect(SELECTORS_SRC).toMatch(/isVisible/);
    // Falls back to attached-as-match when the handle has no isVisible method.
    expect(SELECTORS_SRC).toMatch(/typeof maybeVisible === "function"/);
  });
});
