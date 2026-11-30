import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";
import LinuxUnitSequencer from "./linux-unit-sequencer.mjs";
import WindowsUnitSequencer from "./windows-unit-sequencer.mjs";
import CiRetryReporter from "./vitest-ci-reporter.mjs";

const costs = JSON.parse(fs.readFileSync(new URL("./linux-unit-costs.json", import.meta.url), "utf8"));
const rendererCosts = JSON.parse(fs.readFileSync(new URL("./linux-renderer-unit-costs.json", import.meta.url), "utf8"));
const windowsCosts = JSON.parse(fs.readFileSync(new URL("./windows-unit-costs.json", import.meta.url), "utf8"));
const root = "/fixture/repository";
const specification = (file, project = "desktop-main", directory = root) => ({
  moduleId: `${directory}/${file}`,
  project: { name: project },
});
const context = (index, count, directory = root) => ({
  config: { root: directory, shard: { index, count } },
});
const weight = (spec) => costs.files[path.posix.relative(root, spec.moduleId)] ?? costs.fallbackMs;
const load = (specs) => specs.reduce((sum, spec) => sum + weight(spec), 0);

// Rule: no lane may have more than one indivisible file's estimated work
// above another lane. File-count/hash allocation violates this on the actual
// Linux outliers even though it gives each lane roughly the same file count.
it("balances the measured Linux main-process outliers within one file's cost", async () => {
  const specs = Object.keys(costs.files).map((file) => specification(file));
  const lanes = await Promise.all([1, 2].map((index) => new LinuxUnitSequencer(context(index, 2)).shard(specs)));
  expect(Math.abs(load(lanes[0]) - load(lanes[1]))).toBeLessThanOrEqual(Math.max(...specs.map(weight)));
});

it("balances measured registry split outliers across four lanes", async () => {
  // Passing file measurements from full four-lane Linux run 46448751965.
  const measured = {
    "backend-registry.test.ts": 9100,
    "backend-registry-turn-queue.test.ts": 6601,
    "thread-archive-coordinator-integration.test.ts": 6857,
    "thread-directory-service-integration.test.ts": 6998,
    "thread-workspace-service-integration.test.ts": 9123,
  };
  const specs = Object.keys(measured).map((file) => specification(`apps/desktop/src/main/__tests__/${file}`));
  const lanes = await Promise.all([1, 2, 3, 4].map((index) => new LinuxUnitSequencer(context(index, 4)).shard(specs)));
  const actualWork = lanes.map((lane) =>
    lane.reduce((sum, spec) => sum + measured[path.posix.basename(spec.moduleId)], 0));
  // Five files on four lanes require a pair. Pairing the two smallest
  // measured files attains the minimum possible peak.
  const durations = Object.values(measured).sort((a, b) => a - b);
  const minimumPeak = Math.max(durations.at(-1), durations[0] + durations[1]);
  expect(Math.max(...actualWork)).toBe(minimumPeak);
});

it("balances the measured renderer outliers within one file's cost", async () => {
  const specs = Object.keys(rendererCosts.files).map((file) => specification(file, "desktop-renderer"));
  const weight = (spec) => rendererCosts.files[path.posix.relative(root, spec.moduleId)] ?? rendererCosts.fallbackMs;
  const load = (specs) => specs.reduce((sum, spec) => sum + weight(spec), 0);
  const lanes = await Promise.all([1, 2].map((index) => new LinuxUnitSequencer(context(index, 2)).shard(specs)));
  expect(Math.abs(load(lanes[0]) - load(lanes[1]))).toBeLessThanOrEqual(Math.max(...specs.map(weight)));
});

it.each([[2, 6], [4, 1]])("balances renderer outliers across %i lanes with %i new files", async (count, newFiles) => {
  const specs = [...Object.keys(rendererCosts.files), ...Array.from({ length: newFiles }, (_, index) => `new/${index}.test.ts`)]
    .map((file) => specification(file, "desktop-renderer"));
  const weight = (spec) => rendererCosts.files[path.posix.relative(root, spec.moduleId)] ?? rendererCosts.fallbackMs;
  const lanes = await Promise.all(Array.from({ length: count }, (_, index) => new LinuxUnitSequencer(context(index + 1, count)).shard(specs)));
  const loads = lanes.map((lane) => lane.reduce((sum, spec) => sum + weight(spec), 0));
  expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...specs.map(weight)));
});

it("partitions every selection exactly once with order- and checkout-independent ownership", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("desktop-main", "desktop-renderer"),
    fc.uniqueArray(fc.integer({ min: 0, max: 2000 }), { minLength: 1, maxLength: 80, size: "max" }),
    fc.integer({ min: 1, max: 8 }),
    async (project, ids, count) => {
      const measured = project === "desktop-main" ? costs : rendererCosts;
      const weight = (spec) => measured.files[path.posix.relative(root, spec.moduleId)] ?? measured.fallbackMs;
      const load = (specs) => specs.reduce((sum, spec) => sum + weight(spec), 0);
      const files = [...Object.keys(measured.files), ...ids.map((id) => `new/${id}.test.ts`)];
      const specs = files.map((file) => specification(file, project));
      const lanes = await Promise.all(Array.from({ length: count }, (_, i) => new LinuxUnitSequencer(context(i + 1, count)).shard(specs)));
      expect(lanes.flat().map((spec) => spec.moduleId).sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
      const loads = lanes.map(load);
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...specs.map(weight)));
      for (let i = 0; i < count; i++) {
        const otherRoot = "/another/checkout";
        const relocated = files.toReversed().map((file) => specification(file, project, otherRoot));
        const replay = await new LinuxUnitSequencer(context(i + 1, count, otherRoot)).shard(relocated);
        expect(replay.map((spec) => path.posix.relative(otherRoot, spec.moduleId)).sort())
          .toEqual(lanes[i].map((spec) => path.posix.relative(root, spec.moduleId)).sort());
      }
    },
  ));
});

it("preserves Vitest ownership of every other project, including a shared module path", async () => {
  const main = Object.keys(costs.files).map((file) => specification(file));
  const renderer = Object.keys(rendererCosts.files).map((file) => specification(file, "desktop-renderer"));
  const others = main.map((spec, index) => ({ ...spec, project: { name: index % 2 ? "desktop-renderer-node" : "shared" } }));
  const specs = [...main, ...renderer, ...others];
  for (const index of [1, 2]) {
    const ctx = context(index, 2);
    const retained = (spec) => spec.project.name !== "desktop-main" && spec.project.name !== "desktop-renderer";
    const expected = (await new BaseSequencer(ctx).shard(specs)).filter(retained);
    const actual = (await new LinuxUnitSequencer(ctx).shard(specs)).filter(retained);
    expect(actual).toEqual(expected);
  }
});

it("gives the completion reporter the same selection as the test pool", async () => {
  const specs = [...Object.keys(costs.files).map((file) => specification(file)),
    ...Object.keys(rendererCosts.files).map((file) => specification(file, "desktop-renderer"))];
  // The reporter writes a progress report at run start. Keep it away from the
  // CI lane's own report, which this variable names inside a CI worker.
  const inherited = process.env.PWRAGENT_CI_TEST_REPORT;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-sequencer-report-"));
  process.env.PWRAGENT_CI_TEST_REPORT = path.join(directory, "report.json");
  try {
    for (const index of [1, 2]) {
      const ctx = context(index, 2);
      ctx.config.sequence = { sequencer: LinuxUnitSequencer };
      const reporter = new CiRetryReporter();
      reporter.onInit(ctx);
      const selected = await new LinuxUnitSequencer(ctx).shard(specs);
      await reporter.onTestRunStart(selected);
      expect(reporter.planned).toEqual(selected.map((spec) => JSON.stringify([spec.project.name, spec.moduleId])));
    }
  } finally {
    if (inherited === undefined) delete process.env.PWRAGENT_CI_TEST_REPORT;
    else process.env.PWRAGENT_CI_TEST_REPORT = inherited;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("does not stack the heaviest desktop-main and desktop-renderer files into lane 1", async () => {
  const mainSpecs = Object.keys(costs.files).map((file) => specification(file));
  const rendererSpecs = Object.keys(rendererCosts.files).map((file) => specification(file, "desktop-renderer"));
  const heaviestMain = Object.entries(costs.files).sort((a, b) => b[1] - a[1])[0][0];
  const heaviestRenderer = Object.entries(rendererCosts.files).sort((a, b) => b[1] - a[1])[0][0];
  for (const count of [2, 4, 6]) {
    const lane1 = await new LinuxUnitSequencer(context(1, count)).shard([...mainSpecs, ...rendererSpecs]);
    const files = new Set(lane1.map((spec) => path.posix.relative(root, spec.moduleId)));
    expect(files.has(heaviestMain) && files.has(heaviestRenderer)).toBe(false);
  }
});

it("balances measured Windows desktop-main and owner-core outliers within one file's cost", async () => {
  const specs = Object.keys(windowsCosts.files).map((file) =>
    specification(file, file.startsWith("packages/owner-core/") ? "owner-core" : "desktop-main"));
  const winWeight = (spec) => windowsCosts.files[path.posix.relative(root, spec.moduleId)] ?? windowsCosts.fallbackMs;
  const winLoad = (lane) => lane.reduce((sum, spec) => sum + winWeight(spec), 0);
  const lanes = await Promise.all([1, 2, 3, 4].map((index) => new WindowsUnitSequencer(context(index, 4)).shard(specs)));
  expect(lanes.flat().map((spec) => spec.moduleId).sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
  const loads = lanes.map(winLoad);
  expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...specs.map(winWeight)));
});

// Rule: every Linux lane finishes inside its 10-minute step with a 25%
// reserve on the slowest runner measured. Full-suite run 46448751965 measured
// 2,517s of per-file work across all four lanes (up from 1,761s on 2026-11-17),
// with the largest file at 108s, slowest runner at 1.22x, and Vitest Duration
// at 0.608 of summed file work. Four lanes cross 75% of the deadline (547s > 450s);
// six lanes restore the 25% reserve (391s <= 450s).
it("gives every Linux CI lane deadline headroom on the slowest measured runner", () => {
  const workflow = fs.readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.split("\n  test:\n")[1].split("\n  test-result:\n")[0];
  // A pull request's test plan can narrow the matrix; the default is the full suite.
  const lanes = job.match(/lane: \$\{\{ fromJSON\(.+ \|\| '\[([\d, ]+)\]'\) \}\}/)[1].split(",").map(Number);
  const shards = Number(job.match(/--config vitest\.linux-ci\.mts --shard=\{0\}\/(\d+) /)[1]);
  const deadlineSeconds = Number(job.match(/name: Test\n\s+id: unit-tests\n(?:\s+.*\n)*?\s+timeout-minutes: (\d+)\n/)[1]) * 60;
  expect(lanes).toEqual(Array.from({ length: shards }, (_, index) => index + 1));
  const suiteWorkSeconds = 2517;
  const largestFileSeconds = 108;
  const slowestRunner = 1.22;
  const durationPerWork = 0.608;
  const heaviestLaneSeconds = (suiteWorkSeconds / shards + largestFileSeconds) * slowestRunner * durationPerWork;
  expect(heaviestLaneSeconds).toBeLessThanOrEqual(deadlineSeconds * 0.75);
});
