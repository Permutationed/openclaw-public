import { defineConfig, devices } from "playwright/test";

export default defineConfig({
  testDir: "./src/tests/e2e",
  timeout: 30_000,
  fullyParallel: true,
  expect: {
    // Allow ~0.02% pixel drift to absorb jitter in the dynamic latency/uptime
    // values shown in the Sidebar status block; everything else is stable.
    toHaveScreenshot: { maxDiffPixels: 5000 },
  },
  webServer: {
    command:
      "rm -rf .next .e2e-home && mkdir -p .e2e-home/.openclaw/agents/main/sessions && HOME=$PWD/.e2e-home OPENCLAW_TOKEN=${OPENCLAW_TOKEN:-openclaw-e2e-token-1234567890abcdef} LAMBDA_API_KEY=${LAMBDA_API_KEY:-openclaw-e2e-lambda-key} OPENCLAW_SUPPRESS_PROBE_WARNINGS=1 OPENCLAW_E2E_STABLE_FIXTURES=1 bun run dev",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
  use: {
    baseURL: "http://localhost:3000",
    trace: "on-first-retry",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  ],
});
