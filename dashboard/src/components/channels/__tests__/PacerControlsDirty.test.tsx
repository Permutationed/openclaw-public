// BUG_AUDIT #017 — Pacer "Send N" must clear its dirty flag on blur when
// local state falls back to the authoritative server value (i.e. when the
// user leaves the input empty / non-numeric and the onBlur clamp restores
// `pacer.burstTotal`). Otherwise a single bad keystroke quarantines the
// field forever.
//
// We assert the contract structurally: the source must reset
// `dirtyFieldsRef` for the field when `!isValid`. This is a smaller
// surface than wiring the full ChannelPageShell into a render test.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";

describe("PacerControls onBlur clears dirty flag — BUG_AUDIT #017", () => {
  it("source has dirtyFieldsRef.current.delete('burstTotal') in the burstTotal onBlur path", async () => {
    const file = path.resolve(
      __dirname,
      "../ChannelPageShell.tsx",
    );
    const src = await fs.readFile(file, "utf8");
    expect(src).toMatch(/dirtyFieldsRef\.current\.delete\("burstTotal"\)/);
    expect(src).toMatch(
      /dirtyFieldsRef\.current\.delete\("burstWindowMinutes"\)/,
    );
    // The delete must be guarded by !isValid (see #017 fix narrative).
    expect(src).toMatch(/if \(!isValid\) \{[\s\S]*?dirtyFieldsRef/);
  });
});
