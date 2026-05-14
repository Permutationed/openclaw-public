import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("Settings API & Gateway surface", () => {
  const SRC = readFileSync(
    new URL("../components/settings/SettingsClient.tsx", import.meta.url),
    "utf8",
  );

  test("Gateway port row includes the resolved port value", () => {
    const apiRegion = SRC.slice(
      SRC.indexOf('title="API & Gateway"'),
      SRC.indexOf('skey="Plugins"'),
    );
    expect(apiRegion).toContain("data.gateway.port");
  });
});
