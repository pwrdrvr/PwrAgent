import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const scripts = fileURLToPath(new URL(".", import.meta.url));
const scratch = fileURLToPath(new URL("../../.local/", import.meta.url));

// Builds a narrowed Linux plan of 151 files, which crosses the two-lane
// threshold, and returns a function that runs one lane of it.
function narrowedPlan(directory, sequencerSource) {
  const importPath = (from, file) =>
    JSON.stringify(path.relative(from, path.join(scripts, file)).split(path.sep).join("/"));
  writeFileSync(path.join(directory, "vitest.linux-ci.mts"), `
    ${sequencerSource(importPath(directory, "linux-unit-sequencer.mjs"))}
    export default { test: {
      name: "desktop-main",
      include: ["case-*.test.mjs"],
      globals: true,
      isolate: false,
      maxWorkers: 1,
      sequence: { sequencer: Sequencer },
    } };
  `);
  const reporterDirectory = path.join(directory, "scripts", "ci");
  mkdirSync(reporterDirectory, { recursive: true });
  writeFileSync(path.join(reporterDirectory, "vitest-ci-reporter.mjs"),
    `export { default } from ${importPath(reporterDirectory, "vitest-ci-reporter.mjs")};`);
  const selected = Array.from({ length: 151 }, (_, index) => ({
    project: "desktop-main",
    file: `case-${String(index + 1).padStart(3, "0")}.test.mjs`,
  }));
  for (const file of ["case-000.test.mjs", ...selected.map((spec) => spec.file)]) {
    writeFileSync(path.join(directory, file), 'test("passes", () => {});\n');
  }
  const planDirectory = path.join(directory, ".local", "ci", "pr-test-impact");
  mkdirSync(planDirectory, { recursive: true });
  writeFileSync(path.join(planDirectory, "plan.json"), JSON.stringify({ plan: { unit: { mode: "selected", selected } } }));
  const runLane = (lane) => {
    const report = path.join(directory, `lane-${lane}.json`);
    const result = spawnSync(process.execPath, [path.join(scripts, "run-pr-test-impact.mjs"), "unit", "linux", String(lane)], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: "", PWRAGENT_CI_TEST_REPORT: report },
    });
    return { result, report };
  };
  return { selected, runLane };
}

it("runs every selected Linux spec exactly once across two narrowed lanes", () => {
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(path.join(scratch, "unit-shards-"));
  try {
    // Equal fallback costs assign the sorted desktop-main files to
    // alternating lanes.
    const { selected, runLane } = narrowedPlan(directory, (sequencer) => `import Sequencer from ${sequencer};`);
    const lanes = [1, 2].map((lane) => {
      const { result, report } = runLane(lane);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const { complete, suites } = JSON.parse(readFileSync(report, "utf8"));
      expect(complete).toBe(true);
      return suites.map(({ project, file }) => ({ project, file: path.basename(file) }));
    });

    expect(lanes.map((specs) => specs.length)).toEqual([76, 75]);
    expect(lanes.flat().sort((a, b) => a.file.localeCompare(b.file))).toEqual(selected);
    for (const [index, specs] of lanes.entries()) {
      const expected = selected.filter((_, offset) => offset % 2 === index);
      expect(specs.sort((a, b) => a.file.localeCompare(b.file))).toEqual(expected);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("fails a narrowed lane before running tests when the plan is not sharded", () => {
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(path.join(scratch, "unit-shards-"));
  try {
    // Vitest 5.1.1 ran every explicit spec in every lane. A sequencer that
    // ignores the shard reproduces that lane.
    const { runLane } = narrowedPlan(directory, (sequencer) => `
      import LinuxUnitSequencer from ${sequencer};
      class Sequencer extends LinuxUnitSequencer { async shard(specs) { return specs; } }
    `);
    const { result, report } = runLane(1);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Lane 1 of 2 received all 151 selected files; the plan was not sharded");
    expect(existsSync(report)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
