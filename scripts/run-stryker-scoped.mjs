#!/usr/bin/env node
/**
 * Scoped local mutation testing runner for PwrAgent boundary mappers.
 *
 * Keeps `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` isolated
 * inside gitignored `.local/stryker-eval/` so workspace `package.json`,
 * `pnpm-lock.yaml`, and per-worktree `node_modules` stay lean.
 *
 * Examples:
 *   pnpm audit:mutation --mutate apps/desktop/src/main/federation/federation-event-stream.ts
 *   pnpm audit:mutation --mutate apps/desktop/src/main/transcript-images.ts:516-571,apps/desktop/src/main/transcript-images.ts:778-863
 *   pnpm audit:mutation --diff origin/main --testFiles apps/desktop/src/main/__tests__/federation-event-stream.test.ts
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLocalCpuBudget } from "./local-cpu-budget.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STRYKER_EVAL_DIR = path.join(REPO_ROOT, ".local", "stryker-eval");
const STRYKER_VERSION = "10.1.1";

const DEFAULT_TEST_FILES_BY_SOURCE = new Map([
  [
    "apps/desktop/src/main/federation/federation-event-stream.ts",
    [
      "apps/desktop/src/main/__tests__/federation-event-stream.test.ts",
      "apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts",
      "apps/desktop/src/main/__tests__/federation-live-event-delivery.property.test.ts",
      "apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts",
      "apps/desktop/src/main/__tests__/differential-parity.test.ts",
    ],
  ],
  [
    "apps/desktop/src/main/federation/federation-runtime.ts",
    [
      "apps/desktop/src/main/__tests__/federation-live-event-delivery.property.test.ts",
      "apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts",
      "apps/desktop/src/main/__tests__/federation-directory-set-watch.test.ts",
      "apps/desktop/src/main/__tests__/federation-thread-todo-feed-relay.test.ts",
      "apps/desktop/src/main/__tests__/differential-parity.test.ts",
    ],
  ],
  [
    "apps/desktop/src/main/transcript-images.ts",
    [
      "apps/desktop/src/main/__tests__/transcript-image-protocol.test.ts",
      "apps/desktop/src/main/__tests__/transcript-image-read-security.property.test.ts",
      "apps/desktop/src/main/__tests__/acp-transcript-images.test.ts",
      "apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts",
      "apps/desktop/src/main/__tests__/pwrsnap-inline-media.property.test.ts",
    ],
  ],
  [
    "apps/desktop/src/main/app-server/acp-backend-adapter.ts",
    [
      "apps/desktop/src/main/__tests__/acp-backend-adapter.test.ts",
      "apps/desktop/src/main/__tests__/acp-backend-adapter.property.test.ts",
      "apps/desktop/src/main/__tests__/acp-transcript-images.test.ts",
      "apps/desktop/src/main/__tests__/acp-image-replay.test.ts",
    ],
  ],
]);

export function isMutableProductionTsPath(filePath) {
  const normalized = filePath.replaceAll("\\", "/");
  if (!/\.(ts|tsx)$/.test(normalized)) return false;
  if (normalized.endsWith(".d.ts")) return false;
  if (normalized.includes("/__tests__/") || normalized.startsWith("__tests__/")) return false;
  if (/\.(test|spec)\.(ts|tsx)$/.test(normalized)) return false;
  if (normalized.startsWith("apps/desktop/e2e/") || normalized.startsWith("docs/")) return false;
  return normalized.startsWith("apps/") || normalized.startsWith("packages/");
}

/**
 * Parse `git diff --unified=0` output into Stryker line-range specs
 * (`path/to/file.ts:start-end`), filtering strictly to mutable production TS files.
 */
export function parseUnifiedDiffMutationRanges(diffText) {
  const ranges = [];
  let currentFile = undefined;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      const candidate = line.slice("+++ b/".length).trim();
      currentFile = isMutableProductionTsPath(candidate) ? candidate : undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      currentFile = undefined;
      continue;
    }
    if (!currentFile || !line.startsWith("@@ ")) continue;
    const match = /\+(\d+)(?:,(\d+))?/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(start) || start <= 0 || !Number.isInteger(count) || count <= 0) {
      continue;
    }
    const end = start + count - 1;
    ranges.push(`${currentFile}:${start}-${end}`);
  }
  return ranges;
}

export function stripLineRange(mutateSpec) {
  const match = /^(.+?):\d+(?::\d+)?-\d+(?::\d+)?$/.exec(mutateSpec);
  return match ? match[1] : mutateSpec;
}

export function resolveDefaultTestFiles(mutateSpecs) {
  const found = new Set();
  for (const spec of mutateSpecs) {
    const file = stripLineRange(spec).replaceAll("\\", "/");
    const preset = DEFAULT_TEST_FILES_BY_SOURCE.get(file);
    if (preset) {
      for (const testFile of preset) found.add(testFile);
    }
  }
  return [...found];
}

function parseCliArgs(argv) {
  const options = {
    mutate: [],
    testFiles: [],
    diffBase: undefined,
    concurrency: undefined,
    incremental: true,
    force: false,
    dryRun: false,
    installOnly: false,
    printSurvivors: true,
    maxSurvivors: 30,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--mutate" || arg === "-m") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a comma-separated list of file or file:start-end targets.`);
      options.mutate.push(...value.split(",").map((v) => v.trim()).filter(Boolean));
    } else if (arg === "--testFiles" || arg === "-t") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a comma-separated list of Vitest test files.`);
      options.testFiles.push(...value.split(",").map((v) => v.trim()).filter(Boolean));
    } else if (arg === "--diff") {
      const value = argv[++i];
      if (!value) throw new Error("--diff requires a Git ref (e.g. origin/main or HEAD~1).");
      options.diffBase = value;
    } else if (arg === "--concurrency" || arg === "-c") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error("--concurrency must be a positive integer.");
      options.concurrency = value;
    } else if (arg === "--no-incremental") {
      options.incremental = false;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--dry-run" || arg === "--dryRunOnly") {
      options.dryRun = true;
    } else if (arg === "--install-only") {
      options.installOnly = true;
    } else if (arg === "--no-survivors") {
      options.printSurvivors = false;
    } else if (arg === "--max-survivors") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error("--max-survivors must be a positive integer.");
      options.maxSurvivors = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Usage: pnpm audit:mutation [options]

Options:
  -m, --mutate <specs>      Comma-separated files or line ranges (file.ts:start-end)
  --diff <baseRef>          Derive line ranges from git diff --unified=0 <baseRef>
  -t, --testFiles <files>   Comma-separated Vitest test files (auto-selected for known boundary presets)
  -c, --concurrency <n>     Stryker worker count (default: min(3, local CPU budget))
  --no-incremental          Disable Stryker incremental cache
  --force                   Force full re-run when --incremental is active
  --dry-run                 Instrument & run dry-run only (report mutant count)
  --install-only            Install pinned Stryker packages into .local/stryker-eval/ and exit
  --no-survivors            Skip bounded survivor summary output
  --max-survivors <n>       Max surviving mutants printed in summary (default: 30)
  -h, --help                Show this help
`);
}

export function toPosixRelative(filePath, rootDir = REPO_ROOT) {
  return path.relative(rootDir, filePath).replaceAll("\\", "/");
}

export function validateDiffBase(diffBase) {
  const trimmed = diffBase.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`Invalid --diff ref: ${JSON.stringify(diffBase)}. Ref must be non-empty and must not start with "-".`);
  }
  return trimmed;
}

export function buildGitDiffArgs(resolvedBase) {
  return [
    "-c",
    "core.quotepath=false",
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    resolvedBase,
    "--",
  ];
}

export function resolveDiffTarget(
  diffBase,
  runGit = (args) =>
    execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    }),
) {
  const validRef = validateDiffBase(diffBase);
  if (validRef.includes("..")) {
    return validRef;
  }
  const mergeBase = runGit(["merge-base", validRef, "HEAD"]).trim();
  if (!mergeBase) {
    throw new Error(`Could not determine merge-base between ${validRef} and HEAD.`);
  }
  return mergeBase;
}

export function assertSpawnSucceeded(result, label) {
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`${label} terminated by signal ${result.signal}.`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} exited with code ${result.status ?? 1}.`);
  }
}

function ensureStrykerInstalled() {
  const strykerEntry = path.join(
    STRYKER_EVAL_DIR,
    "node_modules",
    "@stryker-mutator",
    "core",
    "bin",
    "stryker.js",
  );
  const vitestRunnerEntry = path.join(
    STRYKER_EVAL_DIR,
    "node_modules",
    "@stryker-mutator",
    "vitest-runner",
    "dist",
    "src",
    "index.js",
  );
  if (existsSync(strykerEntry) && existsSync(vitestRunnerEntry)) {
    return { strykerEntry, vitestRunnerEntry };
  }
  mkdirSync(STRYKER_EVAL_DIR, { recursive: true });
  console.log(`Installing @stryker-mutator/{core,vitest-runner}@${STRYKER_VERSION} into .local/stryker-eval/...`);
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(
    npmCommand,
    [
      "--prefix",
      STRYKER_EVAL_DIR,
      "install",
      "--no-save",
      "--no-audit",
      "--no-fund",
      `@stryker-mutator/core@${STRYKER_VERSION}`,
      `@stryker-mutator/vitest-runner@${STRYKER_VERSION}`,
    ],
    {
      cwd: REPO_ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  assertSpawnSucceeded(result, `Installing StrykerJS in ${STRYKER_EVAL_DIR}`);
  return { strykerEntry, vitestRunnerEntry };
}

function printBoundedSurvivorSummary(reportPath, maxSurvivors) {
  if (!existsSync(reportPath)) return;
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const survivors = [];
  const uncovered = [];
  for (const [filePath, fileData] of Object.entries(report.files ?? {})) {
    for (const mutant of fileData.mutants ?? []) {
      if (mutant.status === "Survived") {
        survivors.push({ filePath, mutant });
      } else if (mutant.status === "NoCoverage") {
        uncovered.push({ filePath, mutant });
      }
    }
  }
  console.log(`\nSurvivor summary: ${survivors.length} survived, ${uncovered.length} no-coverage (showing up to ${maxSurvivors} survived).`);
  for (const { filePath, mutant } of survivors.slice(0, maxSurvivors)) {
    const start = mutant.location?.start;
    console.log(
      `  [Survived] ${filePath}:${start?.line ?? "?"}:${start?.column ?? "?"} `
      + `[${mutant.mutatorName}] -> ${JSON.stringify(mutant.replacement)} (cov:${mutant.coveredBy?.length ?? 0})`,
    );
  }
}

export function resolveRunInputs(
  options,
  runGit = (args) =>
    execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    }),
) {
  const mutateTargets = [...options.mutate];
  if (options.diffBase) {
    const resolvedBase = resolveDiffTarget(options.diffBase, runGit);
    const diffText = runGit(buildGitDiffArgs(resolvedBase));
    const diffRanges = parseUnifiedDiffMutationRanges(diffText);
    mutateTargets.push(...diffRanges);
  }

  const dedupedMutate = [...new Set(mutateTargets)];
  if (dedupedMutate.length === 0) {
    throw new Error("No mutation targets selected. Pass --mutate <file[:start-end]> or --diff <baseRef>.");
  }

  const testFiles = options.testFiles.length > 0
    ? [...new Set(options.testFiles)]
    : resolveDefaultTestFiles(dedupedMutate);
  if (testFiles.length === 0) {
    throw new Error(
      "No --testFiles provided and no default preset matched the selected target(s). "
      + "Pass --testFiles <path1,path2> explicitly to keep mutation runs bounded.",
    );
  }

  return { dedupedMutate, testFiles };
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (options.installOnly) {
    ensureStrykerInstalled();
    console.log(`StrykerJS ${STRYKER_VERSION} ready at ${STRYKER_EVAL_DIR}`);
    return;
  }

  // Validate targets and test files before downloading ~97 MB into .local/stryker-eval/.
  const { dedupedMutate, testFiles } = resolveRunInputs(options);
  const { strykerEntry, vitestRunnerEntry } = ensureStrykerInstalled();

  const budget = resolveLocalCpuBudget({ cwd: REPO_ROOT });
  const defaultConcurrency = Math.max(1, Math.min(3, budget?.units ?? 3));
  const concurrency = options.concurrency ?? defaultConcurrency;

  mkdirSync(STRYKER_EVAL_DIR, { recursive: true });
  const reportPath = path.join(STRYKER_EVAL_DIR, "scoped-report.json");
  const incrementalFile = path.join(STRYKER_EVAL_DIR, "scoped-incremental.json");
  const generatedConfigPath = path.join(STRYKER_EVAL_DIR, "stryker.generated.mjs");

  const configObject = {
    testRunner: "vitest",
    plugins: [toPosixRelative(vitestRunnerEntry)],
    vitest: {
      configFile: "vitest.workspace.mts",
      related: false,
      pool: "forks",
    },
    disableTypeChecks: false,
    coverageAnalysis: "perTest",
    ignoreStatic: true,
    concurrency,
    timeoutMS: 15000,
    mutate: dedupedMutate,
    testFiles,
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
      fileName: toPosixRelative(reportPath),
    },
    tempDirName: toPosixRelative(path.join(STRYKER_EVAL_DIR, ".stryker-tmp-scoped")),
    cleanTempDir: "always",
  };

  writeFileSync(
    generatedConfigPath,
    `export default ${JSON.stringify(configObject, null, 2)};\n`,
    "utf8",
  );

  const strykerArgs = ["run", toPosixRelative(generatedConfigPath)];
  if (options.incremental && !options.dryRun) {
    strykerArgs.push("--incremental", "--incrementalFile", toPosixRelative(incrementalFile));
  }
  if (options.force) strykerArgs.push("--force");
  if (options.dryRun) strykerArgs.push("--dryRunOnly");

  console.log(
    `Running scoped StrykerJS (concurrency=${concurrency}, targets=${dedupedMutate.length}, testFiles=${testFiles.length})...`,
  );
  const runResult = spawnSync(process.execPath, [strykerEntry, ...strykerArgs], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (runResult.error) {
    throw new Error(`StrykerJS failed to spawn: ${runResult.error.message}`);
  }
  if (runResult.signal) {
    process.kill(process.pid, runResult.signal);
    return;
  }
  if (runResult.status !== 0) {
    process.exit(runResult.status ?? 1);
  }
  if (options.printSurvivors && !options.dryRun) {
    printBoundedSurvivorSummary(reportPath, options.maxSurvivors);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
