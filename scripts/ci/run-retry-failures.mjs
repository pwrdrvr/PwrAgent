import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { collectedE2eFilesMatch, describeUnfinishedUnitRun, groupUnitRetries, planE2eRetry, planUnitRetry, shutdownRetryRefusal, unitRetryNamePattern, verifyE2eRetry, verifyInitialE2eRun, verifyInitialUnitRun, unresolvedUnitTests } from "./retry-failures.mjs";

const directory = path.resolve(".local/ci/retry");
const read = (name) => JSON.parse(readFileSync(path.join(directory, name), "utf8"));
const summary = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};
const budget = 20;
const closedShutdownCircuit = { schemaVersion: 1, consecutiveAbnormalCloses: 0, open: false, forceKilledInStreak: false };
const plannedE2eFiles = () => {
  const list = process.env.E2E_TEST_LIST;
  return list ? readFileSync(list, "utf8").trimEnd().split("\n") : undefined;
};

function retryUnits() {
  if (!existsSync(path.join(directory, "unit-first.json"))) {
    throw new Error("The first unit run wrote no report; it failed or stopped before Vitest started running tests (see the Test step log)");
  }
  const first = read("unit-first.json");
  const unfinished = describeUnfinishedUnitRun(first);
  if (unfinished) {
    summary("### Unit retry unavailable: the first run did not finish");
    for (const line of unfinished) summary(line);
    process.exitCode = 1;
    return;
  }
  const plan = planUnitRetry(first, budget);
  summary(`### Unit retry: ${plan.tests.length} initially failed test(s), budget ${budget}`);
  for (const test of plan.tests) {
    summary(`- ${test.project}: ${test.file} — ${test.name}`);
  }
  finishLane(runGroups(groupUnitRetries(plan, first)));
}

// Only the shard can transfer failures. Standalone retries and the final
// gate must fail if even one selected test is still red.
function finishLane(failed) {
  const lane = process.argv[3];
  if (!lane) {
    if (failed.length) throw new Error("Unit tests still failing");
    return;
  }
  const tests = failed.map(({ id, name, project, file }) => ({
    id, name, project, file: path.relative(process.cwd(), file).replaceAll("\\", "/"),
  }));
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, `${lane}.json`), JSON.stringify({ lane, tests }));
  if (tests.length) summary(`Delegated ${tests.length} unresolved test(s) to the unit retry job.`);
}

function replayUnits() {
  const tests = JSON.parse(readFileSync(process.env.UNIT_REPLAY_FILE, "utf8"));
  if (!tests.length) throw new Error("No tests selected for replay");
  // Keep name filters local to one file, even across different shards.
  const groups = new Map();
  for (const test of tests) {
    const file = path.resolve(test.file).replaceAll("\\", "/");
    const key = JSON.stringify([test.project, file]);
    if (!groups.has(key)) groups.set(key, { project: test.project, files: [file], tests: [] });
    groups.get(key).tests.push({ ...test, file });
    summary(`- ${test.project}: ${test.file} — ${test.name}`);
  }
  mkdirSync(directory, { recursive: true });
  const failed = runGroups(groups.values());
  if (failed.length) throw new Error(`${failed.length} test(s) still failing. Rerun this job to replay the selected tests.`);
  summary(`All ${tests.length} unresolved tests passed on the fresh runner.`);
}

function runGroups(groups) {
  const failed = [];
  let index = 0;
  for (const { project, files, tests } of groups) {
    const pattern = unitRetryNamePattern(tests);
    const report = path.join(directory, `unit-retry-${index++}.json`);
    rmSync(report, { force: true });
    const result = spawnSync(process.execPath, [
      path.resolve("node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.workspace.mts",
      `--project=${project}`, ...files, "--testNamePattern", pattern,
      "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs",
    ], { stdio: "inherit", env: { ...process.env, PWRAGENT_CI_TEST_REPORT: report } });
    failed.push(...unresolvedUnitTests({ tests }, JSON.parse(readFileSync(report, "utf8")), result.status));
  }
  if (!failed.length) summary("All selected unit tests passed on retry.");
  return failed;
}

function prepareE2e() {
  const first = read("e2e-first.json");
  const files = plannedE2eFiles();
  if (files && !collectedE2eFilesMatch(first, files)) throw new Error("The E2E slice did not collect every planned file");
  const plan = planE2eRetry(first, read("e2e-last.json"), budget);
  let circuitLine;
  if (process.env.PWRAGENT_E2E_SHUTDOWN_CIRCUIT_BREAKER === "1") {
    const circuit = path.resolve("apps/desktop/test-results/electron-shutdown-circuit.json");
    // The fixture writes the file at the first recorded close; none means no close.
    const state = existsSync(circuit) ? JSON.parse(readFileSync(circuit, "utf8")) : closedShutdownCircuit;
    const refusal = shutdownRetryRefusal(state);
    if (refusal) throw new Error(`Electron shutdown circuit: ${refusal}`);
    // Playwright clears test-results/ at startup; global setup restores this
    // through PWRAGENT_E2E_SHUTDOWN_CIRCUIT_SEED_FILE so the retry continues the circuit.
    writeFileSync(path.join(directory, "e2e-shutdown-circuit-seed.json"), `${JSON.stringify(state)}\n`);
    circuitLine = `The retry continues the Electron shutdown circuit at ${state.consecutiveAbnormalCloses} consecutive abnormal close(s).`;
  }
  summary(`### E2E retry: ${plan.tests.length} initially failed test(s), budget ${budget}`);
  if (circuitLine) summary(circuitLine);
  for (const test of plan.tests) summary(`- ${test.name}`);
  // Playwright clears these locations at startup. Preserve the first attempt.
  for (const name of ["test-results", "playwright-report"]) {
    const source = path.resolve("apps/desktop", name);
    if (existsSync(source)) cpSync(source, path.join(directory, `first-${name}`), { recursive: true });
  }
}

function verifyE2e() {
  const plan = planE2eRetry(read("e2e-first.json"), read("e2e-first-last.json"), budget);
  const passed = process.env.PWRAGENT_RETRY_OUTCOME === "success" && verifyE2eRetry(plan, read("e2e-retry.json"));
  summary(passed ? "All selected E2E tests passed on retry." : "E2E retry failed or did not run the selected tests.");
  if (!passed) process.exitCode = 1;
}

try {
  mkdirSync(directory, { recursive: true });
  switch (process.argv[2]) {
    case "unit": retryUnits(); break;
    case "unit-replay": replayUnits(); break;
    case "unit-verify": {
      const report = read("unit-first.json");
      if (!verifyInitialUnitRun(report)) throw new Error("The unit slice did not complete successfully");
      finishLane([]);
      const tests = report.suites.flatMap((suite) => suite.tests);
      const passed = tests.filter((test) => test.state === "passed").length;
      summary(`Unit slice completed: ${tests.length} discovered, ${passed} passed, ${tests.length - passed} skipped.`);
      break;
    }
    case "e2e-first-verify": {
      const report = read("e2e-first.json");
      if (!verifyInitialE2eRun(report, plannedE2eFiles())) {
        throw new Error("The E2E slice did not complete every planned file successfully");
      }
      const expected = report.tests.filter((test) => test.outcome === "expected").length;
      summary(`E2E slice completed: ${report.tests.length} discovered, ${expected} expected outcomes, ${report.tests.length - expected} skipped.`);
      break;
    }
    case "e2e-prepare":
      prepareE2e();
      cpSync(path.join(directory, "e2e-last.json"), path.join(directory, "e2e-first-last.json"));
      break;
    case "e2e-verify": verifyE2e(); break;
    default: throw new Error("Unknown CI test verification command");
  }
} catch (error) {
  summary(`Retry unavailable: ${error.message}`);
  process.exitCode = 1;
}
