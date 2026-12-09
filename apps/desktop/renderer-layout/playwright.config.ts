import { defineConfig } from "@playwright/test";

const port = process.env.CI ? 5591 : 0;

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  outputDir: "../test-results/renderer-layout",
  workers: 1,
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
    command: `pnpm exec vite --config vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    // Playwright exports named captures as uppercase environment variables.
    // Its baseURL fixture reads PLAYWRIGHT_TEST_BASE_URL in each worker.
    wait: { stdout: /\bLocal:\s+(?<playwright_test_base_url>http:\/\/127\.0\.0\.1:\d+)\// },
  },
});
