import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sameTestIds } from "./retry-failures.mjs";

export default class CiRetryReporter {
  errors = 0;

  onBegin(config, suite) {
    this.suite = suite;
    this.rootDir = config.rootDir;
    this.selectedIds = suite.allTests().map((test) => test.id);
  }

  onError() {
    this.errors++;
  }

  onEnd(result) {
    const destination = process.env.PWRAGENT_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRAGENT_CI_TEST_REPORT is required");
    mkdirSync(path.dirname(destination), { recursive: true });
    const tests = this.suite?.allTests().map((test) => ({
      id: test.id,
      file: path.relative(this.rootDir, test.location.file).split(path.sep).join("/"),
      name: test.titlePath().filter(Boolean).join(" > "),
      outcome: test.outcome(),
      durationMs: test.results.reduce((sum, attempt) => sum + attempt.duration, 0),
      completed: test.results.length > 0
        && test.results.every((attempt) => attempt.status !== "interrupted")
        && (test.outcome() !== "skipped" || test.expectedStatus === "skipped"),
    })) ?? [];
    writeFileSync(destination, JSON.stringify({
      status: result.status,
      complete: result.status !== "interrupted" && tests.length > 0
        && sameTestIds(this.selectedIds, tests.map((test) => test.id))
        && tests.every((test) => test.completed),
      errors: this.errors,
      tests,
    }));
  }
}
