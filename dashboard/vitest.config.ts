import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": resolve(__dirname, "src") },
  },
  test: {
    projects: [
      {
        resolve: { alias: { "@": resolve(__dirname, "src") } },
        test: {
          name: "dashboard-stats",
          include: ["src/lib/dashboard/__tests__/**/*.test.ts"],
          environment: "node",
          setupFiles: ["./src/tests/vitest-setup.ts"],
        },
      },
      {
        resolve: { alias: { "@": resolve(__dirname, "src") } },
        test: {
          name: "rest",
          exclude: ["src/lib/dashboard/__tests__/**"],
          environment: "happy-dom",
          setupFiles: ["./src/tests/vitest-setup.ts"],
        },
      },
    ],
  },
});
