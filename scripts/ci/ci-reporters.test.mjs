import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import VitestReporter from "./vitest-ci-reporter.mjs";
import PlaywrightReporter from "./playwright-ci-reporter.mjs";

const directories = [];
afterEach(() => {
  delete process.env.PWRAGENT_CI_TEST_REPORT;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function reportFile() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-ci-reporter-"));
  directories.push(directory);
  process.env.PWRAGENT_CI_TEST_REPORT = path.join(directory, "report.json");
  return process.env.PWRAGENT_CI_TEST_REPORT;
}

describe("CI completion reporters", () => {
  it("requires exactly the Vitest modules selected by the lane's sequencer", async () => {
    for (let mask = 1; mask < 16; mask++) {
      const destination = reportFile();
      const project = { name: "desktop-main" };
      const all = Array.from({ length: 4 }, (_, i) => ({ project, moduleId: `/test-${i}` }));
      const selected = all.filter((_, i) => mask & (1 << i));
      class Sequencer {
        async shard() { throw new Error("Vitest has already selected the lane"); }
      }
      const reporter = new VitestReporter();
      reporter.onInit({ config: { shard: { index: 1, count: 4 }, sequence: { sequencer: Sequencer } } });
      await reporter.onTestRunStart(selected);
      const modules = selected.map((specification) => ({
        ...specification,
        errors: () => [],
        children: { allSuites: () => [], allTests: () => [] },
      }));
      for (const module of modules) {
        reporter.onTestModuleCollected(module);
        reporter.onTestModuleEnd(module);
      }
      reporter.onTestRunEnd(modules, [], "passed");
      expect(JSON.parse(readFileSync(destination, "utf8")).complete).toBe(true);
      reporter.finished.pop();
      reporter.onTestRunEnd(modules, [], "passed");
      expect(JSON.parse(readFileSync(destination, "utf8")).complete).toBe(false);
    }
  });

  it("distinguishes intentional Playwright skips from tests that never ran", () => {
    for (const [outcome, expectedStatus, results, complete] of [
      ["expected", "passed", [{ status: "passed", duration: 250 }], true],
      ["skipped", "skipped", [{ status: "skipped", duration: 0 }], true],
      ["skipped", "passed", [{ status: "skipped", duration: 0 }], false],
      ["skipped", "passed", [], false],
      ["unexpected", "passed", [{ status: "interrupted", duration: 10 }], false],
    ]) {
      const destination = reportFile();
      const reporter = new PlaywrightReporter();
      reporter.onBegin({ rootDir: process.cwd() }, { allTests: () => [{
        id: "test", location: { file: path.resolve("test.spec.ts") }, titlePath: () => ["test"], outcome: () => outcome, expectedStatus, results,
      }] });
      reporter.onEnd({ status: "failed" });
      const report = JSON.parse(readFileSync(destination, "utf8"));
      expect(report.complete).toBe(complete);
      expect(report.tests[0].durationMs).toBe(results[0]?.duration ?? 0);
    }
  });

  it("logs failed Vitest assertions before run end and bounds their report fields", () => {
    const destination = reportFile();
    const logError = vi.fn();
    const reporter = new VitestReporter();
    reporter.onInit({ config: {}, logger: { error: logError } });
    const error = {
      message: `cut 133: ${"x".repeat(5_000)}`,
      diff: `\x1b[31m- <div>received</div>\x1b[39m\n${"🧪".repeat(2_000)}`,
      stack: "AssertionError: cut 133\n    at /test.mjs:32:5\n    at /runner.mjs:9:3",
    };
    const project = { name: "desktop-renderer" };
    const tests = ["failed", "passed", "skipped"].map((state) => ({
      id: state,
      project,
      fullName: state,
      result: () => ({ state, errors: [error] }),
      options: { mode: "run" },
    }));
    for (const test of tests) {
      reporter.onTestCaseReady(test);
      reporter.onTestCaseResult(test);
    }
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("cut 133:");
    expect(logError.mock.calls[0][0]).toContain("- <div>received</div>");
    expect(logError.mock.calls[0][0]).toContain("/test.mjs:32:5");

    reporter.onTestRunEnd([{
      project,
      moduleId: "/test.mjs",
      errors: () => [],
      children: { allSuites: () => [], allTests: () => tests },
    }], [], "failed");
    const [failed, passed, skipped] = JSON.parse(readFileSync(destination, "utf8")).suites[0].tests;
    expect(failed).toMatchObject({ state: "failed", started: true, completed: true });
    const { message, diff, stackLocation } = failed.failure;
    expect(message).toMatch(/^cut 133: x/);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(1024);
    expect(diff).toMatch(/^- <div>received<\/div>\n🧪/u);
    expect(diff).toMatch(/…$/u);
    expect(diff).not.toMatch(/[\u001b\ufffd]/u);
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(4096);
    expect(stackLocation).toBe("/test.mjs:32:5");
    expect(passed).not.toHaveProperty("failure");
    expect(skipped).not.toHaveProperty("failure");
  });

  it("compares each collected Vitest test ID with the module's final results", async () => {
    for (const change of ["none", "reorder", "missing", "extra", "replace", "duplicate"]) {
      const destination = reportFile();
      const project = { name: "desktop-main" };
      const specification = { project, moduleId: "/test" };
      const makeTest = (id) => ({ id, fullName: id, result: () => ({ state: "passed" }), options: { mode: "run" } });
      let tests = [makeTest("a"), makeTest("b")];
      const module = { ...specification, errors: () => [], children: { allSuites: () => [], allTests: () => tests } };
      const reporter = new VitestReporter();
      reporter.onInit({ config: { shard: null } });
      await reporter.onTestRunStart([specification]);
      reporter.onTestModuleCollected(module);
      if (change === "reorder") tests = tests.toReversed();
      if (change === "missing") tests.pop();
      if (change === "extra") tests.push(makeTest("c"));
      if (change === "replace") tests[1] = makeTest("c");
      if (change === "duplicate") tests[1] = makeTest("a");
      for (const test of tests) {
        reporter.onTestCaseReady(test);
        reporter.onTestCaseResult(test);
      }
      reporter.onTestModuleEnd(module);
      reporter.onTestRunEnd([module], [], "passed");
      expect(JSON.parse(readFileSync(destination, "utf8")).complete, change).toBe(change === "none" || change === "reorder");
    }
  });

  it("compares Playwright's selected test IDs before and after execution", () => {
    for (const change of ["none", "reorder", "missing", "extra", "replace", "duplicate"]) {
      const destination = reportFile();
      const makeTest = (id) => ({ id, location: { file: path.resolve("test.spec.ts") }, titlePath: () => [id], outcome: () => "expected", expectedStatus: "passed", results: [{ status: "passed", duration: 10 }] });
      let tests = [makeTest("a"), makeTest("b")];
      const reporter = new PlaywrightReporter();
      reporter.onBegin({ rootDir: process.cwd() }, { allTests: () => tests });
      if (change === "reorder") tests = tests.toReversed();
      if (change === "missing") tests.pop();
      if (change === "extra") tests.push(makeTest("c"));
      if (change === "replace") tests[1] = makeTest("c");
      if (change === "duplicate") tests[1] = makeTest("a");
      reporter.onEnd({ status: "passed" });
      expect(JSON.parse(readFileSync(destination, "utf8")).complete, change).toBe(change === "none" || change === "reorder");
    }
  });
});
