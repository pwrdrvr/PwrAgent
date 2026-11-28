import assert from "node:assert/strict";
import { test } from "vitest";
import { createSlice } from "./flake-report.mjs";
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
const inputs = { diff, pullNumber: 8, inventory, testOnly: () => true, readSource: (revision) => revision === "base" ? before : after };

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
  ];
  const report = { sha: "merge", headSha: "head", runId: "1", attempt: 1, slices };
  const plan = {
    diff, plan: { e2e: { mode: "full" } },
    linuxE2eShadow: { version: 1, pullNumber: 8, specs: [animationSpec] },
  };
  const result = evaluateLinuxE2eShadow(plan, report);
  assert.equal(result.measured, true);
  assert.equal(result.observedFailures, 3);
  assert.equal(result.omittedCases, 3);
  assert.equal(result.omittedTestMs, 3000);
  assert.deepEqual(result.omittedFailures.map(({ id, retry }) => [id, retry]), [["still fails", "failed"], ["recovered", "recovered"]]);
  for (const incomplete of [slices.slice(1), slices.slice(0, -1), slices.map((s) => ({ ...s, files: undefined }))]) {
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
  assert.equal(totals.omittedTestMs, 3000);
});
