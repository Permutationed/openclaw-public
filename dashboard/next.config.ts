import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Next 16 silently rejects dev fetches whose Origin doesn't appear here.
  // Browsers reach the dev server via both http://127.0.0.1:18790 and
  // http://localhost:18790 (and IPv6 ::1 on some setups) — list all three so
  // an operator using `localhost` doesn't get a confusing CSRF block.
  allowedDevOrigins: ["127.0.0.1", "localhost", "::1"],
  serverExternalPackages: [
    "better-sqlite3",
    "mem0ai",
    "playwright",
    "playwright-core",
    "playwright-extra",
    "puppeteer-extra-plugin-stealth",
    "puppeteer-extra",
  ],
  turbopack: {
    root: process.cwd(),
  },
  outputFileTracingExcludes: {
    "/*": [
      "./*.md",
      "./next.config.ts",
      "./playwright.config.ts",
      "./postcss.config.mjs",
      "./tsconfig.json",
      "./tsconfig.tsbuildinfo",
      "./vitest.config.ts",
      "./docs/**/*",
      "./scripts/**/*",
      "./src/tests/**/*",
    ],
  },
  experimental: {
    proxyTimeout: 600_000,
  },
  images: {
    unoptimized: true,
  },
  poweredByHeader: false,
  // React strict mode runs effect setup/cleanup twice in dev, surfacing
  // missing-cleanup bugs in the dashboard's heavy SSE/socket/interval code.
  // Disable only with a written justification.
  reactStrictMode: true,
  async redirects() {
    return [
      { source: "/actions", destination: "/", permanent: true },
      { source: "/audit", destination: "/history", permanent: true },
      { source: "/sessions", destination: "/history?tab=transcripts", permanent: true },
      { source: "/schedule", destination: "/history?tab=schedule", permanent: true },
    ];
  },
};

export default nextConfig;
