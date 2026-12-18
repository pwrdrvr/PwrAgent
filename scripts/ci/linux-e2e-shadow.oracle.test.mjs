import assert from "node:assert/strict";
import { test } from "vitest";
import { createSlice } from "./flake-report.mjs";
import { harnessReferences } from "./pr-test-impact.mjs";
import { planLinuxE2eShadow } from "./pr-test-impact-linux-e2e-shadow.mjs";
import { evaluateLinuxE2eShadow, summarizeLinuxE2eShadow } from "./report-linux-e2e-shadow.mjs";

const source = "apps/desktop/src/renderer/src/features/composer/composer-image-files.ts";
const before = "export function getAnimationPreservingImageType(value: number) { return value & 2; }";
const after = before.replace("value & 2", "(value & 2) !== 0");
const diff = { head: "head", testedBase: "base", merge: "merge", mergeFiles: [{ status: "M", file: source }] };
const specs = [
  "composer-draft-persistence-regression.spec.ts", "composer-image-normalization.spec.ts",
  "composer-image-thread-switch.spec.ts", "launchpad-composer-bounds.spec.ts", "star-map-composer-attachments.spec.ts",
];
const inventory = () => specs.map((spec) => `apps/desktop/e2e/${spec}`);
const inputs = { diff, pullNumber: 8, inventory, testOnly: () => true, affected: () => [],
  harness: () => ({ specs: [], suite: false }), readSource: (revision) => revision === "base" ? before : after };

test("proposes a list only for a verified edit inside the supported function body", async () => {
  assert.deepEqual((await planLinuxE2eShadow(inputs)).specs, specs);
  const companion = { ...diff, mergeFiles: [...diff.mergeFiles, { status: "M", file: "src/__tests__/companion.test.ts" }] };
  assert.ok(await planLinuxE2eShadow({ ...inputs, diff: companion }));
  const cases = [
    { diff: { ...diff, fallback: "unverified comparison" } },
    { diff: { ...diff, mergeFiles: [{ status: "D", file: source }] } },
    { diff: { ...diff, mergeFiles: [...diff.mergeFiles, { status: "M", file: "apps/desktop/playwright.config.ts" }] } },
    { diff: companion, testOnly: () => false },
    { inventory: () => inventory().slice(1) },
    { readSource: (revision) => revision === "base" ? before : `${after}\nconst flag = false;` },
    { readSource: (revision) => revision === "base" ? before : after.replace("value: number", "value: bigint") },
    { readSource: (revision) => revision === "base" ? before : after.replace("return", "const =") },
  ];
  for (const overrides of cases) assert.equal(await planLinuxE2eShadow({ ...inputs, ...overrides }), undefined);
});

test("rejects companion fixtures reached by Playwright even when Vitest considers them test-only", async () => {
  const companion = { status: "M", file: "apps/desktop/src/main/__tests__/helpers/claude-owner-cli-releases.ts" };
  const playwrightSpec = "apps/desktop/e2e/claude-turn-start.spec.ts";
  const mixed = { ...inputs, diff: { ...diff, mergeFiles: [...diff.mergeFiles, companion] },
    inventory: () => [...inventory(), playwrightSpec] };
  const harness = harnessReferences();
  assert.ok(harness(companion.file).specs.includes(playwrightSpec));
  for (const dependencies of [
    { harness },
    { affected: () => [playwrightSpec] },
    { harness: () => ({ specs: [], suite: true }) },
    { affected: () => { throw new Error("Playwright could not collect tests"); } },
  ]) {
    assert.equal(await planLinuxE2eShadow({ ...mixed, ...dependencies }), undefined);
  }
});

test("compares actual full-run outcomes and discounts incomplete lanes and skips", () => {
  const animationSpec = "composer-image-thread-switch.spec.ts";
  const omittedSpec = "thread-image-fit.spec.ts";
  const caseResult = (file, id, outcome, durationMs = 1000) => ({ file, id, name: id, outcome, durationMs, completed: true });
  const first = (tests) => ({ errors: 0, complete: true, status: "failed", tests });
  const slice = (lane, tests, retries = []) =>
    createSlice({ kind: "e2e", platform: "linux", lane, first: first(tests), retries });
  const slices = [
    slice(1, [caseResult(animationSpec, "preserves and plays pasted animated webp frames", "unexpected")]),
    slice(2, [caseResult(omittedSpec, "still fails", "unexpected"), caseResult(omittedSpec, "recovered", "unexpected")],
      [first([caseResult(omittedSpec, "still fails", "unexpected"), caseResult(omittedSpec, "recovered", "expected")])]),
    slice(3, [caseResult(omittedSpec, "not expected to run", "skipped", 0)]),
    slice(4, [caseResult(omittedSpec, "would omit passing case", "expected")]),
    slice(5, [caseResult(omittedSpec, "lane 5 passing case", "expected")]),
    slice(6, [caseResult(omittedSpec, "lane 6 passing case", "expected")]),
  ];
  const report = { sha: "merge", headSha: "head", runId: "1", attempt: 1, slices };
  const plan = {
    diff, plan: { e2e: { mode: "full" } },
    lanes: { "e2e-linux": [1, 2, 3, 4, 5, 6] },
    linuxE2eShadow: { version: 1, pullNumber: 8, specs: [animationSpec] },
  };
  const result = evaluateLinuxE2eShadow(plan, report);
  assert.equal(result.measured, true);
  assert.equal(result.observedFailures, 3);
  assert.equal(result.omittedCases, 5);
  assert.equal(result.omittedTestMs, 5000);
  assert.deepEqual(result.omittedFailures.map(({ id, retry }) => [id, retry]), [["still fails", "failed"], ["recovered", "recovered"]]);
  // Missing lanes or mismatched lane count must fail closed as inconclusive.
  for (const incomplete of [slices.slice(1), slices.slice(0, 4), slices.map((s) => ({ ...s, files: undefined }))]) {
    const result = evaluateLinuxE2eShadow(plan, { ...report, slices: incomplete });
    assert.equal(result.measured, false);
    assert.equal(result.omittedTestMs, null);
    assert.equal(result.omittedFailures.length, 2);
  }
  assert.throws(() => evaluateLinuxE2eShadow(plan, { ...report, sha: "stale" }), /same PR revision/);
  const totals = summarizeLinuxE2eShadow([result, { ...result, measured: false }]);
  assert.equal(totals.eligiblePullRequests, 1);
  assert.equal(totals.measuredRunsWithFailures, 1);
  assert.equal(totals.inconclusiveRuns, 1);
  assert.equal(totals.greenRuns, 0);
  assert.equal(totals.greenOmittedTestMs, 0);
});

test("rolls up timing only from complete runs with no first-attempt failures", () => {
  const green = { measured: true, observedFailures: 0, omittedTestMs: 1500, omittedFailures: [] };
  const failure = { file: "omitted.spec.ts", id: "late-timeout", retry: "failed" };
  const recovered = { ...failure, id: "transient", retry: "recovered" };
  const totals = summarizeLinuxE2eShadow([
    { ...green, pullNumber: 1 },
    { ...green, pullNumber: 2, omittedTestMs: 2500 },
    { ...green, pullNumber: 3, observedFailures: 1, omittedTestMs: 30000, omittedFailures: [failure] },
    { ...green, pullNumber: 4, observedFailures: 1, omittedTestMs: 500, omittedFailures: [recovered] },
    { ...green, pullNumber: 5, measured: false },
  ]);
  assert.equal(totals.greenRuns, 2);
  assert.equal(totals.greenOmittedTestMs, 4000);
  assert.equal(totals.measuredRunsWithFailures, 2);
  assert.deepEqual(totals.omittedFailures.map(({ id, retry }) => [id, retry]),
    [["late-timeout", "failed"], ["transient", "recovered"]]);
});
