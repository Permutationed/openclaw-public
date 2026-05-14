import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("Settings auto-deploy surface", () => {
  const PAGE_SRC = readFileSync(
    new URL("../app/settings/page.tsx", import.meta.url),
    "utf8",
  );
  const CLIENT_SRC = readFileSync(
    new URL("../components/settings/SettingsClient.tsx", import.meta.url),
    "utf8",
  );

  test("/settings loads live auto-deploy state server-side", () => {
    expect(PAGE_SRC).toMatch(/readDeployStatus/);
    expect(PAGE_SRC).toMatch(/readLaunchctlState/);
    expect(PAGE_SRC).toMatch(/readLogTail\(20\)/);
    expect(PAGE_SRC).toMatch(/autoDeploy:\s*{/);
  });

  test("advanced settings renders the auto-deploy panel target linked from the top bar", () => {
    expect(CLIENT_SRC).toMatch(/AutoDeployPanel/);
    expect(CLIENT_SRC).toMatch(/data={data\.autoDeploy}/);
    expect(CLIENT_SRC).toMatch(/autoDeploy:\s*AutoDeployData/);
  });
});
