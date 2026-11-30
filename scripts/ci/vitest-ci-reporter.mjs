import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isUnitRunComplete } from "./retry-failures.mjs";

const testFailureBeforeShutdown = 2;
const maxLoggedFailures = 20;

function excerpt(text, maxBytes) {
  if (typeof text !== "string" || !text) return undefined;
  const plain = stripVTControlCharacters(text);
  if (Buffer.byteLength(plain) <= maxBytes) return plain;
  const prefix = Buffer.from(plain.slice(0, maxBytes)).subarray(0, maxBytes - 3);
  // Drop an incomplete UTF-8 sequence before adding the three-byte ellipsis.
  return `${new TextDecoder().decode(prefix, { stream: true })}…`;
}

function describeFailure(error) {
  const stackFrame = typeof error?.stack === "string"
    ? error.stack.match(/^[ \t]*at (.+:\d+:\d+\)?)$/m)?.[1]
    : undefined;
  return {
    message: excerpt(error?.message, 1024) ?? "Vitest reported no error message",
    diff: excerpt(error?.diff, 4096),
    stackLocation: excerpt(stackFrame, 512),
  };
}

// Keep this report separate from the JSON timings report.
export default class CiRetryReporter {
  planned = [];
  finished = [];
  collected = [];
  startedTests = new Set();
  finishedTests = new Set();
  loggedFailures = 0;

  onInit(context) {
    this.context = context;
  }

  async onTestRunStart(specifications) {
    // Vitest announces the already-selected shard before starting its pool.
    this.planned = specifications.map((specification) => JSON.stringify([specification.project.name, specification.moduleId]));
    this.loggedFailures = 0;
  }

  onTestModuleEnd(module) {
    this.finished.push(JSON.stringify([module.project.name, module.moduleId]));
  }

  onTestModuleCollected(module) {
    this.collected.push({
      key: JSON.stringify([module.project.name, module.moduleId]),
      ids: [...module.children.allTests()].map((test) => test.id),
    });
  }

  onTestCaseReady(test) {
    this.startedTests.add(test.id);
  }

  onTestCaseResult(test) {
    this.finishedTests.add(test.id);
    if (this.loggedFailures >= maxLoggedFailures) return;
    const { state, errors } = test.result();
    if (state !== "failed") return;

    // The default reporter prints details at run end, which CI timeouts can preempt.
    const { message, diff, stackLocation } = describeFailure(errors?.[0]);
    const name = [excerpt(test.project.name, 512), excerpt(test.fullName, 512)].filter(Boolean).join(" > ");
    const lines = [name, message, diff, stackLocation].filter(Boolean).join("\n").split(/\r\n|\r|\n/);
    this.context.logger.error(`Vitest failure observed:\n${lines.map((line) => `  | ${line}`).join("\n")}`);
    this.loggedFailures++;
  }

  onTestRunEnd(modules, unhandledErrors, reason) {
    const destination = process.env.PWRAGENT_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRAGENT_CI_TEST_REPORT is required");
    const suites = modules.map((module) => ({
      project: module.project.name,
      file: module.moduleId,
      key: JSON.stringify([module.project.name, module.moduleId]),
      errors: module.errors().length
        + [...module.children.allSuites()].reduce((sum, suite) => sum + suite.errors().length, 0),
      tests: [...module.children.allTests()].map((test) => {
        const { state, errors } = test.result();
        return {
          id: test.id,
          name: test.fullName,
          state,
          mode: test.options.mode,
          started: this.startedTests.has(test.id),
          completed: this.finishedTests.has(test.id),
          ...(state === "failed" ? { failure: describeFailure(errors?.[0]) } : {}),
        };
      }),
    }));
    mkdirSync(path.dirname(destination), { recursive: true });
    const completedModules = new Set(this.finished);
    const report = {
      complete: isUnitRunComplete({ reason, planned: this.planned, finished: this.finished, modules: suites, collected: this.collected }),
      shutdownComplete: false,
      reason,
      completion: {
        plannedModules: this.planned.length,
        finishedModules: this.finished.length,
        collectedTests: this.collected.reduce((sum, item) => sum + item.ids.length, 0),
        reportedTests: suites.reduce((sum, suite) => sum + suite.tests.length, 0),
        unfinishedModules: this.planned.filter((key) => !completedModules.has(key)).map((key) => JSON.parse(key)),
      },
      unhandledErrors: unhandledErrors.length,
      suites,
    };
    writeFileSync(destination, JSON.stringify(report));

    // Vitest sets exitCode to 1 for both a failing test and a later close
    // error. Give the test failure a distinct code until shutdown finishes.
    const expectedExitCode = reason === "failed" ? 1 : 0;
    if (this.context.config.watch !== false || !report.complete
      || (process.exitCode ?? 0) !== expectedExitCode) return;
    const codeBeforeShutdown = expectedExitCode === 1 ? testFailureBeforeShutdown : 0;
    if (expectedExitCode === 1) process.exitCode = codeBeforeShutdown;

    // Forced exits still emit 'exit' but skip 'beforeExit'. Require both the
    // event loop to drain and the code to survive Vitest's close handlers.
    let drained = false;
    process.once("beforeExit", () => { drained = true; });
    process.once("exit", (code) => {
      if (!drained || code !== codeBeforeShutdown) return;
      if (expectedExitCode === 1) process.exitCode = expectedExitCode;
      writeFileSync(destination, JSON.stringify({ ...report, shutdownComplete: true }));
    });
  }
}
