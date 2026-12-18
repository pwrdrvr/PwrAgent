import { describe, expect, it } from "vitest";
import {
  buildVitestArgs,
  DEFAULT_BUDGET_SUITES,
  parseProcessBudgetArgs,
} from "./run-process-fanout-budgets.mjs";

describe("run-process-fanout-budgets CLI argument parsing", () => {
  it("preserves DEFAULT_BUDGET_SUITES when space-separated kebab-case Vitest flags are passed", () => {
    const flagPairs = [
      ["--max-workers", "4"],
      ["--min-workers", "2"],
      ["--max-concurrency", "2"],
      ["--test-name-pattern", "sidebar"],
      ["--output-file", "report.json"],
      ["--test-timeout", "10000"],
      ["--hook-timeout", "10000"],
      ["--teardown-timeout", "10000"],
      ["--slow-test-threshold", "500"],
      ["--exclude", "ignored.test.ts"],
      ["--merge-reports", ".vitest-reports"],
      ["--blob-directory", ".vitest-blobs"],
      ["-m", "test"],
      ["--mode", "test"],
      ["-t", "factory"],
      ["--reporter", "dot"],
    ];

    for (const pair of flagPairs) {
      const parsed = buildVitestArgs(["--update", ...pair]);
      expect(parsed.update).toBe(true);
      expect(parsed.hasExplicitTargets).toBe(false);
      expect(parsed.vitestArgs).toEqual([
        "run",
        "--config",
        "vitest.workspace.mts",
        ...DEFAULT_BUDGET_SUITES,
        ...pair,
      ]);
    }
  });

  it("handles equals-separated flags and --no-summary without dropping default suites", () => {
    const parsed = buildVitestArgs([
      "--no-summary",
      "--max-workers=4",
      "--test-name-pattern=title",
    ]);
    expect(parsed.showSummary).toBe(false);
    expect(parsed.hasExplicitTargets).toBe(false);
    expect(parsed.vitestArgs).toEqual([
      "run",
      "--config",
      "vitest.workspace.mts",
      ...DEFAULT_BUDGET_SUITES,
      "--max-workers=4",
      "--test-name-pattern=title",
    ]);
  });

  it("omits DEFAULT_BUDGET_SUITES only when explicit test targets are supplied", () => {
    const explicit = buildVitestArgs([
      "--max-workers",
      "4",
      "apps/desktop/src/main/__tests__/factory-pr-chip-fanout-budget.test.ts",
    ]);
    expect(explicit.hasExplicitTargets).toBe(true);
    expect(explicit.vitestArgs).toEqual([
      "run",
      "--config",
      "vitest.workspace.mts",
      "--max-workers",
      "4",
      "apps/desktop/src/main/__tests__/factory-pr-chip-fanout-budget.test.ts",
    ]);

    const afterDashDash = parseProcessBudgetArgs([
      "--",
      "apps/desktop/src/main/__tests__/process-fanout-budget.test.ts",
    ]);
    expect(afterDashDash.hasExplicitTargets).toBe(true);
  });
});
