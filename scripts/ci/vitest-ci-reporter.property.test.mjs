import { afterEach, expect, it } from "vitest";
import fc from "fast-check";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import VitestReporter, { progressIntervalMs } from "./vitest-ci-reporter.mjs";
import { describeUnfinishedUnitRun } from "./retry-failures.mjs";

// A step timeout kills Vitest without running onTestRunEnd. The rule: at any
// kill point the report on disk is a `running` report whose finished modules
// are exactly those that ended by its last write, whose unfinished modules
// are the rest of the plan, and whose last write is no more than one
// progress interval behind any module that ended after it.

const directories = [];
afterEach(() => {
  delete process.env.PWRAGENT_CI_TEST_REPORT;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const project = { name: "desktop-main" };
// The reporter also logs each failed test as it finishes.
const logger = { error() {} };
const moduleOf = (index, failed) => {
  const test = {
    id: `t${index}`,
    fullName: `case ${index}`,
    project,
    result: () => (failed ? { state: "failed", errors: [{ message: `case ${index} failed` }] } : { state: "passed" }),
    options: { mode: "run" },
  };
  return {
    project,
    moduleId: `/repo/m${index}.test.ts`,
    errors: () => [],
    children: { allSuites: () => [], allTests: () => [test] },
    test,
  };
};

it("leaves a running report that a killed step can explain", () => {
  fc.assert(fc.property(
    fc.array(fc.record({ failed: fc.boolean(), advanceMs: fc.integer({ min: 0, max: 2.5 * progressIntervalMs }) }),
      { minLength: 1, maxLength: 8 }),
    fc.nat(),
    (events, killSeed) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ci-progress-"));
      directories.push(directory);
      const destination = path.join(directory, "unit-first.json");
      process.env.PWRAGENT_CI_TEST_REPORT = destination;
      const start = 1_000_000;
      let clock = start;
      const reporter = new VitestReporter({ now: () => clock });
      reporter.onInit({ config: { watch: false }, logger });
      const modules = events.map((event, index) => moduleOf(index, event.failed));
      reporter.onTestRunStart(modules);
      const killAfter = killSeed % (events.length + 1);
      const ended = [];
      // The model: a write at start, then at a module end once an interval
      // has passed since the previous write.
      let lastWrite = { at: start, count: 0 };
      for (const [index, event] of events.slice(0, killAfter).entries()) {
        clock += event.advanceMs;
        const module = modules[index];
        reporter.onTestModuleCollected(module);
        reporter.onTestCaseReady(module.test);
        reporter.onTestCaseResult(module.test);
        reporter.onTestModuleEnd(module);
        ended.push({ module, at: clock, failed: event.failed });
        if (clock - lastWrite.at >= progressIntervalMs) lastWrite = { at: clock, count: ended.length };
      }

      // Every write is atomic: no partial file survives beside the report.
      expect(readdirSync(directory)).toEqual(["unit-first.json"]);
      const report = JSON.parse(readFileSync(destination, "utf8"));
      expect(report).toMatchObject({ complete: false, shutdownComplete: false, reason: "running" });
      const written = report.suites.map((suite) => suite.file);
      expect(written).toEqual(ended.slice(0, lastWrite.count).map(({ module }) => module.moduleId));
      expect(report.completion.elapsedMs).toBe(lastWrite.at - start);
      // Only modules that ended within one interval of the last write are missing.
      for (const { at } of ended.slice(written.length)) expect(at - lastWrite.at).toBeLessThan(progressIntervalMs);
      expect(report.completion.finishedModules).toBe(written.length);
      expect(report.completion.unfinishedModules.map(([, file]) => file))
        .toEqual(modules.slice(written.length).map((module) => module.moduleId));

      const failures = ended.slice(0, written.length).filter(({ failed }) => failed);
      const lines = describeUnfinishedUnitRun(report);
      expect(lines.filter((line) => line.startsWith("- desktop-main:") && line.includes("— case "))).toHaveLength(failures.length);
      return true;
    },
  ));
});

it("replaces the running report with the final report", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ci-progress-"));
  directories.push(directory);
  const destination = path.join(directory, "unit-first.json");
  process.env.PWRAGENT_CI_TEST_REPORT = destination;
  const reporter = new VitestReporter({ now: () => 0 });
  reporter.onInit({ config: { watch: true }, logger });
  const module = moduleOf(0, false);
  reporter.onTestRunStart([module]);
  expect(JSON.parse(readFileSync(destination, "utf8")).reason).toBe("running");
  reporter.onTestModuleCollected(module);
  reporter.onTestCaseReady(module.test);
  reporter.onTestCaseResult(module.test);
  reporter.onTestModuleEnd(module);
  reporter.onTestRunEnd([module], [], "passed");
  expect(JSON.parse(readFileSync(destination, "utf8"))).toMatchObject({ complete: true, reason: "passed" });
  expect(existsSync(`${destination}.${process.pid}.tmp`)).toBe(false);
});

it("never fails the run over a progress write", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ci-progress-"));
  directories.push(directory);
  const module = moduleOf(0, false);
  const reporter = new VitestReporter({ now: () => 0 });
  reporter.onInit({ config: { watch: true }, logger });
  // A test that builds a reporter has no report to write.
  expect(() => reporter.onTestRunStart([module])).not.toThrow();
  // The destination is unwritable, as when another process holds it.
  process.env.PWRAGENT_CI_TEST_REPORT = path.join(directory, "taken");
  mkdirSync(process.env.PWRAGENT_CI_TEST_REPORT);
  expect(() => reporter.onTestRunStart([module])).not.toThrow();
});

it("writes the final report in place when the atomic rename is refused", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ci-progress-"));
  directories.push(directory);
  const destination = path.join(directory, "unit-first.json");
  process.env.PWRAGENT_CI_TEST_REPORT = destination;
  const reporter = new VitestReporter({ now: () => 0 });
  reporter.onInit({ config: { watch: true }, logger });
  const module = moduleOf(0, false);
  reporter.onTestRunStart([module]);
  reporter.onTestModuleCollected(module);
  reporter.onTestCaseReady(module.test);
  reporter.onTestCaseResult(module.test);
  reporter.onTestModuleEnd(module);
  mkdirSync(`${destination}.${process.pid}.tmp`);
  reporter.onTestRunEnd([module], [], "passed");
  expect(JSON.parse(readFileSync(destination, "utf8"))).toMatchObject({ complete: true, reason: "passed" });
  expect(readdirSync(directory)).toEqual(["unit-first.json"]);
});
