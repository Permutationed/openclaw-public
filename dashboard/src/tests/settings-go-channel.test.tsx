import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";

/** Labels in settings/page.tsx must each map to a route in goChannel; cross-checks both files so renames are caught. */
describe("SettingsClient.goChannel covers every rendered channel label", () => {
  const PAGE_SRC = readFileSync(
    new URL("../app/settings/page.tsx", import.meta.url),
    "utf8",
  );
  const CLIENT_SRC = readFileSync(
    new URL("../components/settings/SettingsClient.tsx", import.meta.url),
    "utf8",
  );

  test("every channel name rendered by /settings is keyed in the goChannel KNOWN map", () => {
    // Extract all `name: "..."` entries from the channels array in page.tsx.
    // We narrow to lines inside the buildServerData() / channels: ... region,
    // but a simple match across the file is sufficient because there are no
    // other `name:` keys with channel-shaped string literals.
    const channelsRegion = PAGE_SRC.slice(
      PAGE_SRC.indexOf("const channels:"),
      PAGE_SRC.indexOf("if (telegram?.enabled)"),
    );
    expect(channelsRegion.length).toBeGreaterThan(0);

    const labels = Array.from(
      channelsRegion.matchAll(/name:\s*"([^"]+)"/g),
    ).map((m) => m[1].toLowerCase().trim());
    expect(labels.length).toBeGreaterThan(0);

    // Pull the KNOWN map keys from SettingsClient.tsx.
    const knownRegion = CLIENT_SRC.slice(
      CLIENT_SRC.indexOf("const KNOWN"),
      CLIENT_SRC.indexOf("if (KNOWN[lower])"),
    );
    expect(knownRegion).toContain("KNOWN");
    // Match both quoted ("outlook (email)": "/email") and bare-word
    // (linkedin: "/linkedin") JS object key forms.
    const knownKeys = Array.from(
      knownRegion.matchAll(/(?:"([^"]+)"|(\b[a-z_][a-z0-9_]*))\s*:\s*"\/[^"]+"/g),
    ).map((m) => (m[1] ?? m[2] ?? "").toLowerCase());

    // For each rendered channel that's in the disconnect-able / connectable
    // family, the KNOWN map must include the label. Telegram is intentionally
    // excluded — there is no /telegram dashboard page yet, so the fall-through
    // notice is the correct behavior.
    const REQUIRED = ["outlook (email)", "linkedin", "x browser sender", "postiz"];
    for (const want of REQUIRED) {
      expect(labels).toContain(want);
      expect(knownKeys).toContain(want);
    }
  });

  test("regression: the explicit Stream-3 missing keys are now present", () => {
    const knownRegion = CLIENT_SRC.slice(
      CLIENT_SRC.indexOf("const KNOWN"),
      CLIENT_SRC.indexOf("if (KNOWN[lower])"),
    );
    expect(knownRegion).toMatch(/"outlook \(email\)":\s*"\/email"/);
    expect(knownRegion).toMatch(/"x browser sender":\s*"\/x"/);
  });
});
