import { availableParallelism } from "node:os";
import { defineConfig } from "@playwright/test";

const workers = process.env.CI ? 4 : Math.max(1, Math.min(4, availableParallelism()));

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  outputDir: "../test-results/renderer-layout",
  workers,
  projects: [{
    name: "chromium",
    use: {
      browserName: "chromium",
      headless: true,
      viewport: { width: 1600, height: 1600 },
      reducedMotion: "reduce",
    },
  }],
  webServer: {
    // Build fixtures once and serve statically so each test context does not
    // request hundreds of unbundled ES modules from Vite's dev server.
    command: "node serve-fixtures.mjs",
    // Playwright exports named captures as uppercase environment variables.
    // Its baseURL fixture reads PLAYWRIGHT_TEST_BASE_URL in each worker.
    wait: { stdout: /\bLocal:\s+(?<playwright_test_base_url>http:\/\/127\.0\.0\.1:\d+)\// },
  },
});
