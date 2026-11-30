#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const order = process.env.ORDER ?? "baseline-first";
const outRoot = process.env.OUT_ROOT ?? ".local/ci/bench-out";
mkdirSync(outRoot, { recursive: true });

const runnerInfo = {
  order,
  model: os.cpus()[0]?.model ?? "unknown",
  workers: os.availableParallelism(),
  release: os.release(),
  node: process.version,
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
};
console.log("Runner", JSON.stringify(runnerInfo));
writeFileSync(path.join(outRoot, "runner.json"), `${JSON.stringify(runnerInfo, null, 2)}\n`);

const expDir = ".github/experiments/wave2-depcruise";
const depcruiseDir = "node_modules/dependency-cruiser";
const backupDir = path.join(os.tmpdir(), "depcruise-orig-backup");
rmSync(backupDir, { recursive: true, force: true });
cpSync(path.join(depcruiseDir, "src"), backupDir, { recursive: true });

function runCmd(cmd, args, { allowFail = false, env = {} } = {}) {
  const started = performance.now();
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  const ms = Math.round(performance.now() - started);
  if (!allowFail && res.status !== 0) {
    console.error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
    console.error(res.stdout);
    console.error(res.stderr);
    throw new Error(`Command failed: ${cmd} ${args.join(" ")}`);
  }
  return { status: res.status ?? 1, ms, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function setVariant(variant) {
  // Restore clean dependency-cruiser src and git tree first
  rmSync(path.join(depcruiseDir, "src"), { recursive: true, force: true });
  cpSync(backupDir, path.join(depcruiseDir, "src"), { recursive: true });
  runCmd("git", ["checkout", "--", "scripts/ci/run-lint-parallel.mjs", "packages/shared/src/auto-compaction.ts", "apps/desktop/src/renderer/src/main.tsx"]);
  rmSync("packages/shared/src/temp-bench-probe.ts", { force: true });
  rmSync("cruise-result.json", { force: true });
  rmSync("main-bytecode.json", { force: true });

  if (variant === "candidate") {
    runCmd("patch", ["-p1", "-d", depcruiseDir, "-i", path.resolve(expDir, "depcruise.patch")]);
    runCmd("git", ["apply", path.resolve(expDir, "run-lint-parallel.patch")]);
  }
}

function runDepcruiseJson(cacheDir, outFile, allowFail = false) {
  const args = [
    "exec", "depcruise",
    "--config", ".dependency-cruiser.cjs",
    ...(cacheDir ? ["--cache", cacheDir, "--cache-strategy", "content"] : []),
    "--output-type", "json",
    "--output-to", outFile,
    "packages/", "apps/desktop/src/",
  ];
  const res = runCmd("pnpm", args, { allowFail });
  const data = JSON.parse(readFileSync(outFile, "utf8"));
  return {
    ms: res.ms,
    status: res.status,
    totalCruised: data.summary.totalCruised,
    totalDependenciesCruised: data.summary.totalDependenciesCruised,
    error: data.summary.error,
    violations: data.summary.violations.map((v) => `${v.rule.name}|${v.from}|${v.to}`).sort(),
  };
}

function parseLintTracks(stdout) {
  const tracks = {};
  for (const match of stdout.matchAll(/\[(?:PASS|FAIL\(\d+\))\] ([^\n]+) \(([0-9.]+)s\)/g)) {
    tracks[match[1]] = Number(match[2]);
  }
  return tracks;
}

function runVariant(variant) {
  console.log(`\n========== Running variant: ${variant} (order=${order}) ==========`);
  setVariant(variant);

  const cacheDir = ".local/ci/depcruise-cache";
  rmSync(cacheDir, { recursive: true, force: true });

  // 1. Cold depcruise + populate cache
  const cold = runDepcruiseJson(cacheDir, path.join(outRoot, `${variant}-cold.json`));
  console.log(`[${variant}] cold:`, cold);
  if (cold.error !== 0) throw new Error(`[${variant}] cold had violations: ${cold.error}`);

  // Save clean seeded cache so Lint parallel step starts from exact main-like cache
  const seededCacheCopy = path.join(os.tmpdir(), `depcruise-seed-${variant}`);
  rmSync(seededCacheCopy, { recursive: true, force: true });
  cpSync(cacheDir, seededCacheCopy, { recursive: true });

  // 2. 1-file edit under packages/shared/src/auto-compaction.ts
  const origAuto = readFileSync("packages/shared/src/auto-compaction.ts", "utf8");
  writeFileSync("packages/shared/src/auto-compaction.ts", `${origAuto}\n// wave2 gha bench edit\n`);
  const edit1 = runDepcruiseJson(cacheDir, path.join(outRoot, `${variant}-edit1.json`));
  console.log(`[${variant}] 1-file edit:`, edit1);
  if (edit1.error !== 0) throw new Error(`[${variant}] edit1 had violations: ${edit1.error}`);

  // 3. Negative control: inject renderer -> node:child_process import while cache is warm
  // (exercises both direct rule match on main.tsx and transitive reachable:true match on renderer-entry.test.tsx)
  const origMainTsx = readFileSync("apps/desktop/src/renderer/src/main.tsx", "utf8");
  writeFileSync(
    "apps/desktop/src/renderer/src/main.tsx",
    `${origMainTsx}\nimport "node:child_process";\n`,
  );
  const neg = runDepcruiseJson(cacheDir, path.join(outRoot, `${variant}-neg.json`), true);
  console.log(`[${variant}] negative control:`, { ms: neg.ms, error: neg.error, violations: neg.violations.slice(0, 5) });
  writeFileSync("apps/desktop/src/renderer/src/main.tsx", origMainTsx);
  if (
    !neg.violations.includes("desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/src/main.tsx|child_process") ||
    !neg.violations.includes("desktop-ui-has-no-native-git-access|apps/desktop/src/renderer/src/__tests__/renderer-entry.test.tsx|child_process")
  ) {
    throw new Error(`[${variant}] negative control missed expected violations: ${JSON.stringify(neg.violations)}`);
  }

  // 4. 1-file add (candidate only — baseline takes another ~230s+ for the same full fallback)
  let add1 = null;
  if (variant === "candidate") {
    rmSync(cacheDir, { recursive: true, force: true });
    cpSync(seededCacheCopy, cacheDir, { recursive: true });
    writeFileSync("packages/shared/src/auto-compaction.ts", origAuto);
    writeFileSync("packages/shared/src/temp-bench-probe.ts", "export const wave2BenchProbe = 1;\n");
    add1 = runDepcruiseJson(cacheDir, path.join(outRoot, `${variant}-add1.json`));
    console.log(`[${variant}] 1-file add:`, add1);
    rmSync("packages/shared/src/temp-bench-probe.ts", { force: true });
  }

  // 5. Full run-lint-parallel.mjs on a 1-file edit with warm main-seeded depcruise cache
  rmSync(cacheDir, { recursive: true, force: true });
  cpSync(seededCacheCopy, cacheDir, { recursive: true });
  writeFileSync("packages/shared/src/auto-compaction.ts", `${origAuto}\n// wave2 gha lint bench edit\n`);
  const lintRun = runCmd("node", ["scripts/ci/run-lint-parallel.mjs"], {
    env: {
      MODEL_RUNTIME_DIR: process.env.MODEL_RUNTIME_DIR ?? "",
      RUN_MODEL_REQUEST: process.env.RUN_MODEL_REQUEST ?? "false",
    },
  });
  const lintTracks = parseLintTracks(lintRun.stdout);
  console.log(`[${variant}] run-lint-parallel.mjs: ${(lintRun.ms / 1000).toFixed(1)}s`, lintTracks);

  // Restore modified source file
  writeFileSync("packages/shared/src/auto-compaction.ts", origAuto);
  rmSync(seededCacheCopy, { recursive: true, force: true });

  return {
    variant,
    cold: { ms: cold.ms, totalCruised: cold.totalCruised, totalDependenciesCruised: cold.totalDependenciesCruised, error: cold.error },
    edit1: { ms: edit1.ms, totalCruised: edit1.totalCruised, totalDependenciesCruised: edit1.totalDependenciesCruised, error: edit1.error },
    add1: add1 ? { ms: add1.ms, totalCruised: add1.totalCruised, totalDependenciesCruised: add1.totalDependenciesCruised, error: add1.error } : null,
    negativeControl: { ms: neg.ms, error: neg.error, violations: neg.violations },
    lintParallel: { ms: lintRun.ms, tracks: lintTracks },
  };
}

const sequence = order === "candidate-first" ? ["candidate", "baseline"] : ["baseline", "candidate"];
const results = {};
for (const variant of sequence) {
  results[variant] = runVariant(variant);
}

// Verify exact parity between baseline and candidate
const b = results.baseline;
const c = results.candidate;
if (b.cold.totalCruised !== c.cold.totalCruised || b.cold.totalDependenciesCruised !== c.cold.totalDependenciesCruised) {
  throw new Error(`Cold inventory mismatch: baseline=${JSON.stringify(b.cold)} candidate=${JSON.stringify(c.cold)}`);
}
if (b.edit1.totalCruised !== c.edit1.totalCruised || b.edit1.totalDependenciesCruised !== c.edit1.totalDependenciesCruised) {
  throw new Error(`Edit1 inventory mismatch: baseline=${JSON.stringify(b.edit1)} candidate=${JSON.stringify(c.edit1)}`);
}
if (JSON.stringify(b.negativeControl.violations) !== JSON.stringify(c.negativeControl.violations)) {
  throw new Error(`Negative control violation mismatch:\nbaseline=${JSON.stringify(b.negativeControl.violations)}\ncandidate=${JSON.stringify(c.negativeControl.violations)}`);
}
if (c.add1.totalCruised !== b.cold.totalCruised + 1) {
  throw new Error(`Add1 module count unexpected: ${c.add1.totalCruised} vs ${b.cold.totalCruised + 1}`);
}

const payload = { runner: runnerInfo, results };
writeFileSync(path.join(outRoot, `bench-${order}.json`), `${JSON.stringify(payload, null, 2)}\n`);

const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;
const pct = (baseMs, candMs) => `${(((candMs - baseMs) / baseMs) * 100).toFixed(1)}%`;
const summary = [
  `### Paired A/B (${order}) — \`${runnerInfo.model}\` (${runnerInfo.workers} vCPU, Node ${runnerInfo.node})`,
  "",
  "| Metric | Baseline | Candidate | Delta | Parity |",
  "| --- | ---: | ---: | ---: | --- |",
  `| depcruise cold | ${fmt(b.cold.ms)} | ${fmt(c.cold.ms)} | ${pct(b.cold.ms, c.cold.ms)} | ${c.cold.totalCruised} mods / ${c.cold.totalDependenciesCruised} deps |`,
  `| depcruise 1-file edit (warm cache) | ${fmt(b.edit1.ms)} | ${fmt(c.edit1.ms)} | ${pct(b.edit1.ms, c.edit1.ms)} | ${c.edit1.totalCruised} mods / ${c.edit1.totalDependenciesCruised} deps |`,
  `| depcruise 1-file add (warm cache) | n/a | ${fmt(c.add1.ms)} | — | ${c.add1.totalCruised} mods |`,
  `| depcruise negative control | ${fmt(b.negativeControl.ms)} | ${fmt(c.negativeControl.ms)} | ${pct(b.negativeControl.ms, c.negativeControl.ms)} | ${c.negativeControl.violations.length} exact violations |`,
  `| **run-lint-parallel.mjs (1-file edit)** | **${fmt(b.lintParallel.ms)}** | **${fmt(c.lintParallel.ms)}** | **${pct(b.lintParallel.ms, c.lintParallel.ms)}** | all tracks PASS |`,
  "",
].join("\n");
console.log("\n" + summary);
if (process.env.GITHUB_STEP_SUMMARY && existsSync(process.env.GITHUB_STEP_SUMMARY)) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
