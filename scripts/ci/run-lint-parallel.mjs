#!/usr/bin/env node
/**
 * Runs the independent Lint checks concurrently across three bounded tracks
 * on the CI Linux runner while preserving every check, artifact, summary, and
 * exit status.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";

const require = createRequire(import.meta.url);
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
const outputPath = process.env.GITHUB_OUTPUT;
const modelRuntimeDir = process.env.MODEL_RUNTIME_DIR || "";
const runModelRequest = process.env.RUN_MODEL_REQUEST === "true" && Boolean(modelRuntimeDir);

function runCommand(label, command, args, envOverrides = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const chunks = [];
    const child = spawn(command, args, {
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      chunks.push(Buffer.from(`${error.stack ?? error.message}\n`));
      resolve({ label, status: 1, ms: Math.round(performance.now() - started), output: Buffer.concat(chunks).toString("utf8") });
    });
    child.on("close", (code, signal) => {
      const status = code ?? (signal ? 1 : 0);
      resolve({ label, status, ms: Math.round(performance.now() - started), output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

// Print each check as it completes. If the step is cancelled at its time limit,
// the log still holds every finished check.
async function runCheck(label, command, args, envOverrides) {
  const result = await runCommand(label, command, args, envOverrides);
  const statusLabel = result.status === 0 ? "PASS" : `FAIL(${result.status})`;
  console.log(`\n::group::[${statusLabel}] ${label} (${(result.ms / 1000).toFixed(1)}s)`);
  if (result.output) process.stdout.write(result.output);
  console.log("::endgroup::");
  return result;
}

async function runSequence(name, steps) {
  const results = [];
  for (const step of steps) {
    const result = await runCheck(step.label, step.command, step.args, step.env);
    results.push(result);
    if (result.status !== 0 && !step.continueOnError) {
      if (step.onFailure) await step.onFailure(result);
      return { name, status: result.status, results };
    }
  }
  return { name, status: 0, results };
}

async function runModelBenchmark() {
  const openCodeNativeBin = `${modelRuntimeDir}/node_modules/opencode-linux-x64/bin/opencode`;
  const env = {
    PWRAGENT_MODEL_BENCH_CODEX: `${modelRuntimeDir}/node_modules/.bin/codex`,
    PWRAGENT_MODEL_BENCH_AGY: `${modelRuntimeDir}/agy`,
    PWRAGENT_MODEL_BENCH_GEMINI: `${modelRuntimeDir}/node_modules/.bin/gemini`,
    PWRAGENT_MODEL_BENCH_KIMI: `${modelRuntimeDir}/node_modules/.bin/kimi`,
    PWRAGENT_MODEL_BENCH_OPENCODE: existsSync(openCodeNativeBin)
      ? openCodeNativeBin
      : `${modelRuntimeDir}/node_modules/.bin/opencode`,
    PWRAGENT_MODEL_BENCH_RESULT: `${process.env.RUNNER_TEMP}/model-request-result.json`,
    PWRAGENT_MODEL_BENCH_MCP_RESULT: `${process.env.RUNNER_TEMP}/model-request-mcp-result.json`,
    PWRAGENT_MODEL_BENCH_WIRE_RESULT: `${process.env.RUNNER_TEMP}/model-request-five-turn.jsonl`,
  };
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    env.PWRAGENT_MODEL_BENCH_BASE_SHA = require("./model-request-report.cjs").testedMergeBase();
  }
  let status = 0;
  const results = [];
  for (const [label, command, args, stepEnv = env] of [
    ["Codex Code Mode handoff compatibility", "node", ["scripts/probe-codex-handoff.mjs", `${modelRuntimeDir}/handoff/node_modules/.bin/codex`]],
    [
      "Model request Vitest budgets",
      "pnpm",
      [
        "test",
        "apps/desktop/src/main/__tests__/model-request-size.test.ts",
        "apps/desktop/src/main/__tests__/acp-supported-agents.test.ts",
        "apps/desktop/src/main/__tests__/agent-instruction-delivery.property.test.ts",
        "apps/desktop/src/main/__tests__/antigravity-mcp-catalog.property.test.ts",
        "scripts/ci/model-request-report.property.test.mjs",
        "scripts/ci/model-request-report.test.mjs",
        "--maxWorkers=2",
      ],
    ],
    [
      "Antigravity workspace pool wire checks",
      "pnpm",
      [
        "test",
        "apps/desktop/src/main/__tests__/model-request-size.test.ts",
        "-t", "keeps owner and sibling instructions and skills outside each model request",
        "--maxWorkers=1",
      ],
      {
        PWRAGENT_MODEL_BENCH_CODEX: env.PWRAGENT_MODEL_BENCH_CODEX,
        PWRAGENT_MODEL_BENCH_AGY: `${modelRuntimeDir}/agy-plain`,
        PWRAGENT_MODEL_BENCH_AGY_VERSION: "1.6.0",
      },
    ],
    ["Native ACP benchmark (Qwen)", "node", ["scripts/ci/native-acp-model-request-benchmark.mjs", `${modelRuntimeDir}/node_modules/.bin/qwen`]],
    ["Native ACP benchmark (Grok)", "node", ["scripts/ci/native-acp-model-request-benchmark.mjs", `${modelRuntimeDir}/node_modules/.bin/grok`, "grok"]],
  ]) {
    const result = await runCheck(label, command, args, stepEnv);
    results.push(result);
    if (result.status !== 0) status = result.status;
  }
  if (summaryPath) {
    appendFileSync(
      summaryPath,
      "\n### ACP protocol contracts\n\nThe owner tests cover all supported ACP routes. Qwen Code and Grok use direct ACP for their model captures.\n",
    );
  }
  return { status, results };
}

async function runFederationHydrationBudget() {
  const env = {};
  if (process.env.RUNNER_TEMP) {
    env.PWRAGENT_FEDERATION_HYDRATION_BENCH_RESULT = `${process.env.RUNNER_TEMP}/federation-hydration-result.json`;
  }
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    env.PWRAGENT_MODEL_BENCH_BASE_SHA = require("./model-request-report.cjs").testedMergeBase();
  }
  return await runCheck(
    "Federation transcript hydration budgets",
    "pnpm",
    [
      "test",
      "apps/desktop/src/main/__tests__/federation-transcript-hydration-budget.test.ts",
      "--maxWorkers=1",
    ],
    env,
  );
}

console.log("Runner", JSON.stringify({
  model: os.cpus()[0]?.model ?? "unknown",
  workers: os.availableParallelism(),
  release: os.release(),
  node: process.version,
}));

const trackDepcruise = (async () => {
  const boundarySeq = await runSequence("dependency-boundaries", [
    {
      label: "Dependency boundaries (depcruise)",
      command: "pnpm",
      args: [
        "exec", "depcruise",
        "--config", ".dependency-cruiser.cjs",
        "--cache", ".local/ci/depcruise-cache",
        "--cache-strategy", "content",
        "--output-type", "json",
        "--output-to", "cruise-result.json",
        "packages/", "apps/desktop/src/",
      ],
    },
    {
      label: "Dependency boundaries (format)",
      command: "pnpm",
      args: ["exec", "depcruise-fmt", "--exit-code", "cruise-result.json"],
      onFailure: async () => {
        if (summaryPath && existsSync("cruise-result.json")) {
          const md = await runCommand("depcruise markdown", "pnpm", ["exec", "depcruise-fmt", "-T", "markdown", "cruise-result.json"]);
          if (md.output) appendFileSync(summaryPath, md.output);
        }
      },
    },
  ]);
  if (!runModelRequest || boundarySeq.status !== 0) {
    return { ...boundarySeq, modelRequestOutcome: "skipped" };
  }
  const bench = await runModelBenchmark();
  return {
    name: boundarySeq.name,
    status: boundarySeq.status || bench.status,
    results: [...boundarySeq.results, ...bench.results],
    modelRequestOutcome: bench.status === 0 ? "success" : "failure",
  };
})();

const trackBytecode = (async () => {
  const bytecodeSeq = await runSequence("bytecode-budgets", [
    { label: "Renderer function bytecode budget", command: "pnpm", args: ["check:renderer-bytecode"] },
    { label: "Main function bytecode budget", command: "pnpm", args: ["check:main-bytecode", "--report", "main-bytecode.json"] },
  ]);
  const hydration = await runFederationHydrationBudget();
  return {
    name: bytecodeSeq.name,
    status: bytecodeSeq.status || hydration.status,
    results: [...bytecodeSeq.results, hydration],
    federationHydrationOutcome: hydration.status === 0 ? "success" : "failure",
  };
})();

const trackQuality = runSequence("static-and-types", [
  { label: "AGENTS.md sizes", command: "pnpm", args: ["lint:agent-instructions"] },
  { label: "License metadata", command: "pnpm", args: ["licenses:check"] },
  { label: "SQL template safety", command: "pnpm", args: ["lint:sql"] },
  { label: "Codex storage boundary", command: "pnpm", args: ["lint:codex-storage"] },
  { label: "Renderer color literals", command: "pnpm", args: ["lint:colors"] },
  { label: "Electron version policy", command: "pnpm", args: ["lint:electron-version"] },
  { label: "Property test CI budget", command: "pnpm", args: ["lint:property-budget"] },
  { label: "Release publication time budget and isolation", command: "node", args: ["scripts/check-release-publication-workflow.mjs"] },
  { label: "Oxlint", command: "pnpm", args: ["lint:oxlint"], env: { OXLINT_THREADS: "2" } },
  { label: "Typed lint", command: "pnpm", args: ["lint:oxlint:typed"], env: { OXLINT_THREADS: "2", GOMAXPROCS: "2" } },
  { label: "Type check", command: "pnpm", args: ["typecheck", "--combined-tests", "--checkers", "2"], env: { GOMAXPROCS: "2" } },
]);

const tracks = await Promise.all([trackDepcruise, trackBytecode, trackQuality]);
const depcruiseTrack = tracks[0];
const bytecodeTrack = tracks[1];

if (outputPath) {
  appendFileSync(outputPath, `model_request_outcome=${depcruiseTrack.modelRequestOutcome}\n`);
  appendFileSync(outputPath, `federation_hydration_outcome=${bytecodeTrack.federationHydrationOutcome}\n`);
}

let exitCode = 0;
for (const track of tracks) {
  if (track.status !== 0) exitCode = track.status;
}

if (exitCode !== 0) {
  for (const track of tracks) {
    for (const result of track.results) {
      if (result.status !== 0) {
        console.error(`::error::${result.label} failed with exit code ${result.status}`);
      }
    }
  }
}

process.exitCode = exitCode;
