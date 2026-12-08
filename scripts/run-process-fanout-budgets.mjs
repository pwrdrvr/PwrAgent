#!/usr/bin/env node
/**
 * Run PwrAgent's checked-in 10x / 100x process and fanout budget suites and
 * print a compact 10x vs. 100x scaling summary from `process-fanout-budgets.json`.
 *
 * Usage:
 *   pnpm test:process-budgets
 *   pnpm test:process-budgets --update
 *   pnpm test:process-budgets --maxWorkers=4 -t "sidebar"
 *   pnpm test:process-budgets apps/desktop/src/main/__tests__/factory-pr-chip-fanout-budget.test.ts
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBudgetThreadEnv, resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const vitestEntry = path.resolve(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const budgetsPath = path.join(
  repositoryRoot,
  "apps/desktop/src/main/__tests__/fixtures/process-fanout-budgets.json",
);

const DEFAULT_BUDGET_SUITES = [
  "apps/desktop/src/main/__tests__/process-fanout-budget.test.ts",
  "apps/desktop/src/main/__tests__/factory-pr-chip-fanout-budget.test.ts",
  "apps/desktop/src/main/__tests__/git-subprocess-fanout-budget.test.ts",
];

// Vitest flags that consume the following argv token as their value when written
// without `=`, so we do not misclassify flag values as explicit test file paths.
const FLAGS_WITH_VALUE = new Set([
  "-c",
  "--config",
  "-t",
  "--testNamePattern",
  "-r",
  "--root",
  "--dir",
  "--project",
  "--reporter",
  "--outputFile",
  "--maxWorkers",
  "--minWorkers",
  "--pool",
  "--shard",
  "--bail",
  "--retry",
  "--testTimeout",
  "--hookTimeout",
  "--teardownTimeout",
  "--environment",
]);

function parseArgs(argv) {
  let update = false;
  let showSummary = true;
  let hasExplicitTargets = false;
  const forwarded = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--update") {
      update = true;
      continue;
    }
    if (token === "--no-summary") {
      showSummary = false;
      continue;
    }
    if (token === "--") {
      forwarded.push(...argv.slice(index));
      if (index + 1 < argv.length) hasExplicitTargets = true;
      break;
    }
    if (token.startsWith("-")) {
      forwarded.push(token);
      if (!token.includes("=") && FLAGS_WITH_VALUE.has(token) && index + 1 < argv.length) {
        index += 1;
        forwarded.push(argv[index]);
      }
      continue;
    }
    hasExplicitTargets = true;
    forwarded.push(token);
  }

  return { update, showSummary, hasExplicitTargets, forwarded };
}

function formatRatio(small, large) {
  if (small === 0) return large === 0 ? "0" : "inf";
  const ratio = large / small;
  return Number.isInteger(ratio) ? `${ratio}x` : `${ratio.toFixed(2)}x`;
}

function printBudgetSummary() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(budgetsPath, "utf8"));
  } catch (error) {
    console.warn(`[process-budgets] could not read ${budgetsPath}: ${error.message}`);
    return;
  }

  const pairs = new Map();
  const standalone = [];
  for (const [scenario, entry] of Object.entries(raw)) {
    if (scenario.endsWith("-10x")) {
      const base = scenario.slice(0, -4);
      const pair = pairs.get(base) ?? {};
      pair.small = entry;
      pairs.set(base, pair);
    } else if (scenario.endsWith("-100x")) {
      const base = scenario.slice(0, -5);
      const pair = pairs.get(base) ?? {};
      pair.large = entry;
      pairs.set(base, pair);
    } else {
      standalone.push([scenario, entry]);
    }
  }

  console.log("\nProcess / Fanout Budgets (10x -> 100x):");
  for (const base of [...pairs.keys()].sort((a, b) => a.localeCompare(b))) {
    const { small, large } = pairs.get(base);
    const keys = [
      ...new Set([
        ...Object.keys(small?.counts ?? {}),
        ...Object.keys(large?.counts ?? {}),
      ]),
    ].sort((a, b) => a.localeCompare(b));
    const summary = keys
      .map((key) => {
        const s = small?.counts?.[key];
        const l = large?.counts?.[key];
        if (s === undefined || l === undefined) return `${key}=${s ?? "?"}->${l ?? "?"}`;
        return `${key}=${s}->${l}(${formatRatio(s, l)})`;
      })
      .join(", ");
    console.log(`  ${base}: ${summary}`);
  }
  for (const [scenario, entry] of standalone.sort(([a], [b]) => a.localeCompare(b))) {
    const summary = Object.entries(entry.counts ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    console.log(`  ${scenario}: ${summary}`);
  }
}

const { update, showSummary, hasExplicitTargets, forwarded } = parseArgs(process.argv.slice(2));
const vitestArgs = [
  "run",
  "--config",
  "vitest.workspace.mts",
  ...(hasExplicitTargets ? [] : DEFAULT_BUDGET_SUITES),
  ...forwarded,
];

const localBudget = resolveLocalCpuBudget({ cwd: repositoryRoot });
const env = {
  ...process.env,
  ...(localBudget ? buildBudgetThreadEnv(localBudget.units, process.env) : {}),
  ...(update ? { UPDATE_PROCESS_FANOUT_BUDGETS: "1" } : {}),
};

const result = spawnSync(process.execPath, [vitestEntry, ...vitestArgs], {
  cwd: repositoryRoot,
  env,
  stdio: "inherit",
});

if (showSummary) {
  printBudgetSummary();
}

if (result.error) throw result.error;
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
