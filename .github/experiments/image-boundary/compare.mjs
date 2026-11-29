import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cases } from "./plan.mjs";

const [fullDirectory, planFile, shadows, destination] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const plan = read(planFile);
mkdirSync(path.dirname(destination), { recursive: true });
const summary = [];
const verdict = { planMode: plan.mode, comparisons: [] };
const spec = (file) => file.replace(/^e2e\//, "");
const ordered = (tests) => tests.map(({ file, id, name, outcome }) => [spec(file), id, name, outcome]).sort();

if (plan.mode !== "shadow") {
  verdict.reason = plan.reason;
  summary.push("Full Linux fallback: " + plan.reason + ". Shadow executions were skipped.");
} else {
  const allTests = (variant) => [1, 2, 3, 4].flatMap((lane) => {
    const directory = path.join(fullDirectory, "image-" + variant + "-" + lane);
    const manifest = read(path.join(directory, "manifest.json"));
    const report = read(path.join(directory, "report.json"));
    assert.equal(manifest.variant, variant);
    assert.equal(manifest.revision, plan.revision);
    assert.equal(manifest.tree, plan.tree);
    assert(report.complete && report.errors === 0, "incomplete full replay");
    return report.tests;
  });
  const baseline = allTests("base");
  for (const [variant, scope] of Object.entries(cases)) {
    const historical = allTests(variant);
    assert.deepEqual(historical.map(({ id }) => id).sort(), baseline.map(({ id }) => id).sort(),
      "the full historical and green case inventories differ");
    const historicalFailures = historical.filter(({ outcome }) => outcome === "unexpected");
    for (const [file, title] of scope.regressions) {
      assert(historicalFailures.some((entry) => spec(entry.file) === file && entry.name.endsWith(title)),
        "Historical regression did not fail as expected: " + title);
    }
    for (const [revision, tests] of [["green", baseline], ["historical", historical]]) {
      const selection = new Set(plan.lists[variant]);
      const failures = tests.filter(({ outcome }) => outcome === "unexpected");
      const directory = path.join(shadows, "image-shadow-" + variant + "-" + revision);
      const manifest = read(path.join(directory, "manifest.json"));
      assert.equal(manifest.revision, plan.revision);
      assert.equal(manifest.tree, plan.tree);
      assert.equal(manifest.variant, revision === "green" ? "base" : variant);
      const replay = read(path.join(directory, "report.json"));
      assert(replay.complete && replay.errors === 0, "incomplete shadow replay");
      const selected = tests.filter(({ file }) => selection.has(spec(file)));
      const sameOutcomes = JSON.stringify(ordered(replay.tests)) === JSON.stringify(ordered(selected));
      const omittedFailures = failures.filter(({ file }) => !selection.has(spec(file)));
      const result = {
        variant, revision, selectedSpecs: [...selection], fullCases: tests.length, shadowCases: replay.tests.length,
        fullCaseMs: tests.reduce((total, entry) => total + entry.durationMs, 0),
        shadowCaseMs: replay.tests.reduce((total, entry) => total + entry.durationMs, 0),
        failures: failures.map(({ file, name }) => ({ file: spec(file), name })),
        omittedFailures: omittedFailures.map(({ file, name }) => ({ file: spec(file), name })),
        sameOutcomes,
      };
      verdict.comparisons.push(result);
      summary.push(variant + " " + revision + " — " + replay.tests.length + " of " + tests.length + " cases, "
        + failures.length + " full-run failures, " + omittedFailures.length + " outside the shadow list");
    }
  }
}
writeFileSync(destination, JSON.stringify(verdict, null, 2) + "\n");
console.log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n\n") + "\n");
if (verdict.comparisons.some(({ omittedFailures, sameOutcomes }) => omittedFailures.length || !sameOutcomes)) {
  process.exitCode = 1;
}
