/**
 * Reproducible PoC StrykerJS configuration for PwrAgent boundary-mapper slices.
 *
 * Prerequisites (isolated outside workspace manifests):
 *   mkdir -p .local/stryker-eval
 *   npm --prefix .local/stryker-eval install --no-save \
 *     @stryker-mutator/core@10.1.1 @stryker-mutator/vitest-runner@10.1.1
 *
 * Example runs:
 *   # 1. Federation event stream (full 261-line module)
 *   .local/stryker-eval/node_modules/.bin/stryker run docs/eval-stryker-and-z3/stryker.poc.config.mjs \
 *     --mutate "apps/desktop/src/main/federation/federation-event-stream.ts" \
 *     --testFiles "apps/desktop/src/main/__tests__/federation-event-stream.test.ts,apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts,apps/desktop/src/main/__tests__/federation-live-event-delivery.property.test.ts,apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts,apps/desktop/src/main/__tests__/differential-parity.test.ts"
 *
 *   # 2. Line-scoped boundary mappers in transcript-images.ts
 *   .local/stryker-eval/node_modules/.bin/stryker run docs/eval-stryker-and-z3/stryker.poc.config.mjs \
 *     --mutate "apps/desktop/src/main/transcript-images.ts:516-571,apps/desktop/src/main/transcript-images.ts:778-863" \
 *     --testFiles "apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts,apps/desktop/src/main/__tests__/transcript-image-read-security.property.test.ts,apps/desktop/src/main/__tests__/acp-transcript-images.test.ts,apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts,apps/desktop/src/main/__tests__/pwrsnap-inline-media.property.test.ts"
 */
export default {
  testRunner: "vitest",
  plugins: [
    ".local/stryker-eval/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js",
  ],
  vitest: {
    configFile: "vitest.workspace.mts",
    related: false,
    pool: "forks",
  },
  // Disable Babel-based global type-check stripping across non-mutated files
  // (avoids unnecessary Babel parse warnings on unrelated files).
  disableTypeChecks: false,
  coverageAnalysis: "perTest",
  // Workaround for Stryker 10.1.1 + Vitest 5.1.1 static-mutant non-activation
  // on module-load constants (see docs/eval-stryker-and-z3/REPORT.md).
  ignoreStatic: true,
  concurrency: 3,
  timeoutMS: 15000,
  mutate: [
    "apps/desktop/src/main/federation/federation-event-stream.ts",
  ],
  testFiles: [
    "apps/desktop/src/main/__tests__/federation-event-stream.test.ts",
    "apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts",
  ],
  // Exclude repo directory symlinks (.claude/skills, .agents) that cause
  // Stryker's sandbox copyFile to throw ENOTSUP on macOS, plus build/doc dirs.
  ignorePatterns: [
    ".local",
    ".claude",
    ".agents",
    "docs",
    "evals",
    "apps/desktop/e2e",
    "apps/desktop/out",
    "apps/desktop/dist",
    "apps/desktop/release",
    "apps/desktop/resources",
    "**/node_modules",
  ],
  reporters: ["clear-text", "json"],
  jsonReporter: {
    fileName: ".local/stryker-eval/stryker-report.json",
  },
  tempDirName: ".local/stryker-eval/.stryker-tmp",
  cleanTempDir: "always",
};
