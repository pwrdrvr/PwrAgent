import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function evaluateLinuxE2eShadow(plan, report) {
  const shadow = plan.linuxE2eShadow;
  if (!shadow || shadow.version !== 1 || !shadow.specs?.length || plan.plan?.e2e?.mode !== "full"
    || !plan.diff?.merge || plan.diff.merge !== report.sha
    || !plan.diff.head || plan.diff.head !== report.headSha) {
    throw new Error("The shadow plan and full Linux E2E report must describe the same PR revision.");
  }
  const selected = new Set(shadow.specs);
  const lanes = report.slices.filter(({ kind, platform }) => kind === "e2e" && platform === "linux");
  const files = lanes.flatMap((lane) => lane.files ?? []);
  const seen = new Set(files.map(({ file }) => file));
  const failures = lanes.flatMap((lane) => lane.failures);
  const expectedLanes = Array.isArray(plan.lanes?.["e2e-linux"]) && plan.lanes["e2e-linux"].length > 0
    ? plan.lanes["e2e-linux"]
    : [1, 2, 3, 4, 5, 6];
  const measured = lanes.length === expectedLanes.length
    && expectedLanes.every((lane) => lanes.some((slice) => slice.lane === lane))
    && lanes.every(({ first, files: laneFiles }) => first.complete && first.errors === 0
      && laneFiles?.length > 0 && laneFiles.reduce((sum, file) => sum + file.tests, 0) === first.tests)
    && shadow.specs.every((spec) => seen.has(spec))
    && failures.every(({ file }) => seen.has(file));
  const omitted = files.filter(({ file }) => !selected.has(file));
  return {
    ...shadow, runId: report.runId, attempt: report.attempt, headSha: report.headSha, generatedAt: report.generatedAt,
    measured,
    collectedSpecs: measured ? seen.size : null,
    omittedTestMs: measured ? omitted.reduce((sum, { durationMs }) => sum + durationMs, 0) : null,
    omittedCases: measured ? omitted.reduce((sum, { tests, skipped }) => sum + tests - skipped, 0) : null,
    observedFailures: failures.length,
    omittedFailures: failures.filter(({ file }) => file && !selected.has(file)),
  };
}

export function summarizeLinuxE2eShadow(reports) {
  const measured = reports.filter((report) => report.measured);
  const green = measured.filter(({ observedFailures }) => observedFailures === 0);
  return {
    eligiblePullRequests: new Set(reports.map(({ pullNumber }) => pullNumber)).size,
    measuredRuns: measured.length,
    inconclusiveRuns: reports.length - measured.length,
    measuredRunsWithFailures: measured.filter(({ observedFailures }) => observedFailures > 0).length,
    greenRuns: green.length,
    greenOmittedTestMs: green.reduce((sum, { omittedTestMs }) => sum + omittedTestMs, 0),
    omittedFailures: reports.flatMap((report) =>
      report.omittedFailures.map((failure) => ({ pullNumber: report.pullNumber, runId: report.runId, ...failure }))),
  };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const minutes = (ms) => (ms / 60_000).toFixed(2);
const misses = (failures) => ["failed", "recovered", "unknown"]
  .map((status) => `${failures.filter(({ retry }) => retry === status).length} ${status}`).join(", ");

function writeComparison(planFile, reportFile, output) {
  const result = evaluateLinuxE2eShadow(readJson(planFile), readJson(reportFile));
  writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
  const timing = !result.measured
    ? "This run is inconclusive because the full suite results were incomplete, had execution errors, or did not include every proposed spec."
    : result.observedFailures > 0
      ? "This run contributes failure evidence. Timing estimates use complete runs with no initial failures."
      : `Would omit ${result.omittedCases} executed cases accounting for ${minutes(result.omittedTestMs)} minutes of test execution. This excludes job setup and parallel elapsed time.`;
  const summary = [
    "### Linux Desktop E2E selection in shadow mode", "",
    `Proposed specs: ${result.specs.join(", ")}. The normal full Linux E2E suite ran.`,
    timing,
    `Observed initial failures: ${result.observedFailures}. Outside the proposed list: ${misses(result.omittedFailures)} on retry.`,
    "The shadow artifact records the exact cases. Green runs measure test volume. Runs with failures measure what the proposed list catches.",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

function rollup(repository, since) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")
    || !/^\d{4}-\d{2}-\d{2}$/.test(since ?? "") || !Number.isFinite(Date.parse(since))) {
    throw new Error("Expected rollup OWNER/REPO YYYY-MM-DD");
  }
  const gh = (...args) => execFileSync("gh", args, { maxBuffer: 8 * 1024 * 1024 });
  const ids = gh("api", "--paginate",
    `repos/${repository}/actions/artifacts?name=linux-e2e-shadow-1&per_page=100`,
    "--jq", `.artifacts[] | select(.expired == false and .created_at >= "${since}T00:00:00Z") | .id`)
    .toString().trim().split(/\s+/).filter(Boolean);
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-e2e-shadow-"));
  try {
    const archive = path.join(directory, "shadow.zip");
    const reports = ids.map((id) => {
      writeFileSync(archive, gh("api", `repos/${repository}/actions/artifacts/${id}/zip`));
      return JSON.parse(execFileSync("unzip", ["-p", archive, "linux-e2e-shadow.json"], { encoding: "utf8" }));
    });
    console.log(JSON.stringify(summarizeLinuxE2eShadow(reports), null, 2));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "compare") writeComparison(...args);
  else if (mode === "rollup") rollup(...args);
  else throw new Error("Expected compare or rollup");
}
