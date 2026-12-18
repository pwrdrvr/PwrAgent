export function sameTestIds(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
  const ids = new Set(expected);
  return ids.size === expected.length && actual.every((id) => typeof id === "string" && id.length > 0 && ids.delete(id))
    && ids.size === 0;
}

export function isUnitRunComplete({ reason, planned, finished, modules, collected }) {
  if ((reason !== "passed" && reason !== "failed") || !Array.isArray(planned) || !planned.length
    || !Array.isArray(finished) || !Array.isArray(modules) || !Array.isArray(collected)) return false;
  const expected = new Set(planned);
  if (expected.size !== planned.length || finished.length !== expected.size || modules.length !== expected.size
    || new Set(finished).size !== expected.size || finished.some((key) => !expected.has(key))) return false;
  const selectedTests = new Map();
  for (const item of collected) {
    if (!expected.has(item.key) || selectedTests.has(item.key)) return false;
    selectedTests.set(item.key, item.ids);
  }
  if (selectedTests.size !== expected.size) return false;
  const found = new Set();
  for (const module of modules) {
    if (!expected.has(module.key) || found.has(module.key) || !Array.isArray(module.tests)) return false;
    found.add(module.key);
    if (!sameTestIds(selectedTests.get(module.key), module.tests.map((test) => test.id))) return false;
    for (const test of module.tests) {
      if (!test.completed || !["passed", "failed", "skipped"].includes(test.state)
        || (test.state === "skipped" && test.mode === "run" && !test.started)) return false;
    }
  }
  return true;
}

// A `running` report is the reporter's last progress write before the step
// was killed, usually by its timeout. It can name failures in finished
// modules, but a retry cannot clear modules that never ran, so this only
// explains the failure.
export function describeUnfinishedUnitRun(report, limit = 10) {
  if (report?.reason !== "running" || !Array.isArray(report.suites) || !report.completion) return undefined;
  const { plannedModules, finishedModules, elapsedMs, unfinishedModules = [] } = report.completion;
  const failed = report.suites.flatMap((suite) => (suite.tests ?? [])
    .filter((test) => test.state === "failed")
    .map((test) => `${suite.project}: ${suite.file} — ${test.name}`));
  const suiteErrors = report.suites.filter((suite) => suite.errors).map((suite) => `${suite.project}: ${suite.file}`);
  const seconds = Number.isFinite(elapsedMs) ? ` after ${Math.round(elapsedMs / 1000)}s` : "";
  const more = (count) => count > limit ? [`- … and ${count - limit} more`] : [];
  return [
    `The first unit run stopped before Vitest finished: the step timed out or the process was killed. Its last progress record${seconds} shows ${finishedModules} of ${plannedModules} modules finished.`,
    `A retry cannot cover the ${unfinishedModules.length} module(s) that never ran, so this lane fails.`,
    ...(failed.length ? [`Failed tests in finished modules (${failed.length}):`, ...failed.slice(0, limit).map((line) => `- ${line}`), ...more(failed.length)] : []),
    ...(suiteErrors.length ? [`Modules with suite-level errors (${suiteErrors.length}):`, ...suiteErrors.slice(0, limit).map((line) => `- ${line}`), ...more(suiteErrors.length)] : []),
    ...(unfinishedModules.length ? [`Unfinished modules (${unfinishedModules.length}):`, ...unfinishedModules.slice(0, limit).map(([project, file]) => `- ${project}: ${file}`), ...more(unfinishedModules.length)] : []),
  ];
}

export function unitRetryNamePattern(tests) {
  return `^(?:${tests.map((test) => test.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
}

export function planUnitRetry(report, budget) {
  if (!report?.complete || report.unhandledErrors !== 0 || !Array.isArray(report.suites)) {
    throw new Error("The first run did not finish cleanly enough to select retries");
  }
  if (report.shutdownComplete !== true) throw new Error("The first unit run did not shut down cleanly");
  const tests = [];
  const ids = new Set();
  for (const suite of report.suites) {
    if (suite.errors || !suite.project || !suite.file || !Array.isArray(suite.tests)) {
      throw new Error("A suite failed outside an individual test");
    }
    const failedNames = new Set();
    for (const test of suite.tests) {
      if (!["passed", "failed", "skipped"].includes(test.state)) {
        throw new Error("The first run left an unfinished test");
      }
      if (test.state !== "failed") continue;
      if (!test.id || !test.name || ids.has(test.id)) throw new Error("Ambiguous test identity");
      if (tests.length >= budget) throw new Error(`Cannot retry more than ${budget} failed tests (budget exceeded)`);
      if (failedNames.has(test.name)) throw new Error(`Cannot select duplicate test name: ${test.name}`);
      failedNames.add(test.name);
      ids.add(test.id);
      tests.push({ ...test, project: suite.project, file: suite.file });
    }
    // The name filter must not also select a passing or skipped sibling.
    if (failedNames.size) {
      for (const test of suite.tests) {
        if (test.state !== "failed" && failedNames.has(test.name)) {
          throw new Error(`Cannot select duplicate test name: ${test.name}`);
        }
      }
    }
  }
  if (!tests.length) {
    throw new Error(`Cannot retry ${tests.length} failed tests (budget: ${budget})`);
  }
  return { tests };
}

export function verifyInitialUnitRun(report) {
  return report?.reason === "passed" && report.complete === true && report.shutdownComplete === true && report.unhandledErrors === 0
    && Array.isArray(report.suites) && report.suites.length > 0
    && report.suites.every((suite) => suite.errors === 0 && Array.isArray(suite.tests)
      && suite.tests.every((test) => test.state === "passed" || test.state === "skipped"))
    && report.suites.some((suite) => suite.tests.some((test) => test.state === "passed"));
}

/**
 * Why the first attempt's Electron shutdown circuit forbids an E2E retry, or
 * undefined when the retry may continue that circuit. The retry is seeded with
 * this state, so the one abnormal close a run tolerates stays counted and one
 * more abnormal close in the retry trips it. A force-kill in the current
 * streak still refuses: Electron ignored a graceful close until the harness
 * killed its process tree, and the runner may not be fit for another launch.
 */
export function shutdownRetryRefusal(state) {
  if (state?.schemaVersion !== 1 || !Number.isInteger(state.consecutiveAbnormalCloses)
    || state.consecutiveAbnormalCloses < 0 || typeof state.open !== "boolean") {
    return "the circuit state is unreadable";
  }
  if (state.open) return "the circuit is open after consecutive abnormal closes";
  // A state without the field may come from a fixture that did not record it.
  if (state.consecutiveAbnormalCloses > 0 && state.forceKilledInStreak !== false) {
    return "the current run of abnormal closes includes a force-killed close";
  }
  return undefined;
}

export function canRetryAfterShutdown(state) {
  return shutdownRetryRefusal(state) === undefined;
}

export function groupUnitRetries(plan, report) {
  const projects = new Map();
  for (const test of plan.tests) {
    projects.set(test.project, [...(projects.get(test.project) ?? []), test]);
  }
  const groups = [];
  for (const [project, tests] of projects) {
    const files = new Set(tests.map((test) => test.file));
    const names = new Set(tests.map((test) => test.name));
    const conflict = report.suites.some((suite) => suite.project === project && files.has(suite.file)
      && suite.tests.some((test) => test.state !== "failed" && names.has(test.name)));
    if (!conflict) {
      groups.push({ project, files: [...files], tests });
      continue;
    }
    for (const file of files) {
      groups.push({ project, files: [file], tests: tests.filter((test) => test.file === file) });
    }
  }
  return groups;
}

export function planE2eRetry(report, lastRun, budget) {
  if (report?.status !== "failed" || report.complete !== true || report.errors !== 0 || !Array.isArray(report.tests)
    || lastRun?.status !== "failed" || !Array.isArray(lastRun.failedTests)) {
    throw new Error("The first E2E run did not produce a complete failure report");
  }
  const failed = report.tests.filter((test) => test.outcome === "unexpected");
  const ids = new Set(failed.map((test) => test.id));
  if (!failed.length || failed.length > budget || ids.size !== failed.length
    || lastRun.failedTests.length !== failed.length
    || lastRun.failedTests.some((id) => !ids.has(id))) {
    throw new Error(`Cannot retry ${failed.length} failed E2E tests (budget: ${budget}); selection is incomplete or ambiguous`);
  }
  return { tests: failed };
}

export function collectedE2eFilesMatch(report, files) {
  const collected = new Set(report?.tests?.map(({ file }) => file));
  return collected.size === files.length && files.every((file) => collected.has(file));
}

export function verifyInitialE2eRun(report, files) {
  if (report?.status !== "passed" || report.complete !== true || report.errors !== 0
    || !Array.isArray(report.tests) || !report.tests.length
    || report.tests.some((test) => test.outcome !== "expected" && test.outcome !== "skipped")) return false;
  if (!files) return report.tests.some((test) => test.outcome === "expected");
  return collectedE2eFilesMatch(report, files);
}

export function verifyE2eRetry(plan, report) {
  if (report?.status !== "passed" || report.complete !== true || report.errors !== 0 || !Array.isArray(report.tests)) return false;
  const expected = new Set(plan.tests.map((test) => test.id));
  return report.tests.length === expected.size
    && report.tests.every((test) => expected.delete(test.id) && test.outcome === "expected")
    && expected.size === 0;
}

export function unresolvedUnitTests(plan, report, status) {
  if (report?.complete !== true || report.shutdownComplete !== true || report.unhandledErrors !== 0
    || !Array.isArray(report.suites)) throw new Error("Unit retry did not finish cleanly");
  const remaining = new Map(plan.tests.map((test) => [test.id, test]));
  if (remaining.size !== plan.tests.length) throw new Error("Duplicate unit replay identity");
  const failed = [];
  for (const suite of report.suites) {
    if (suite.errors !== 0 || !Array.isArray(suite.tests)) throw new Error("Unit retry suite failed");
    for (const test of suite.tests) {
      if (test.state === "skipped") continue;
      const expected = remaining.get(test.id);
      if (!expected || expected.name !== test.name || expected.file !== suite.file || expected.project !== suite.project
        || !["passed", "failed"].includes(test.state)) throw new Error("Unexpected test in unit retry");
      remaining.delete(test.id);
      if (test.state === "failed") failed.push(expected);
    }
  }
  if (remaining.size) throw new Error("Unit retry missed selected tests");
  if (status !== (failed.length ? 1 : 0) || report.reason !== (failed.length ? "failed" : "passed")) {
    throw new Error("Unit retry process and test results disagree");
  }
  return failed;
}
