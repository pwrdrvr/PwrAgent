import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  BASELINE_REL_PATH,
  analyzePropertyBudgetSource,
  evaluatePropertyBudgetBaseline,
  formatEvaluationFailure,
  isPropertyBudgetTestPath,
} from "./lint-property-budget.mjs";

const CHECKER_PATH = "scripts/lint-property-budget.mjs";
const MAX_GIT_OUTPUT_BYTES = 128 * 1024 * 1024;

function git(args, input) {
  return execFileSync("git", args, { input, maxBuffer: MAX_GIT_OUTPUT_BYTES });
}

function* readStagedSources(files) {
  if (files.length === 0) return;

  // Use object IDs so paths with whitespace can be read in one Git invocation.
  const input = files.map(([, oid]) => `${oid}\n`).join("");
  const blobs = git(["cat-file", "--batch"], input);
  let offset = 0;
  for (const [path, oid] of files) {
    const headerEnd = blobs.indexOf(10, offset);
    const [hash, type, size] = blobs.toString("ascii", offset, headerEnd).split(" ");
    if (headerEnd === -1 || hash !== oid || type !== "blob") {
      throw new Error(`Could not read staged test ${path}`);
    }
    const start = headerEnd + 1;
    const end = start + Number(size);
    yield [path, blobs.toString("utf8", start, end)];
    offset = end + 1;
  }
}

function run() {
  const changed = new Set(
    git(["diff", "--cached", "--name-only", "--no-renames", "--no-relative", "-z"])
      .toString("utf8").split("\0"),
  );
  const fullScan = changed.has(BASELINE_REL_PATH) || changed.has(CHECKER_PATH);
  if (!fullScan && ![...changed].some(isPropertyBudgetTestPath)) return;

  const indexedChecker = git(["cat-file", "blob", `:${CHECKER_PATH}`]);
  const workingChecker = readFileSync(new URL("./lint-property-budget.mjs", import.meta.url));
  if (!indexedChecker.equals(workingChecker)) {
    console.error(`${CHECKER_PATH} does not match Git's index. Make the working copy and index agree, then retry.`);
    process.exitCode = 1;
    return;
  }

  const baseline = JSON.parse(git(["show", `:${BASELINE_REL_PATH}`]).toString("utf8"));
  const files = [];
  const entries = git(["ls-files", "--stage", "--full-name", "-z"]).toString("utf8").split("\0");
  for (const entry of entries) {
    const match = /^100(?:644|755) ([0-9a-f]+) 0\t/.exec(entry);
    if (!match) continue;
    const path = entry.slice(match[0].length);
    if ((fullScan || changed.has(path)) && isPropertyBudgetTestPath(path)) {
      files.push([path, match[1]]);
    }
  }

  const violationsByFile = new Map();
  for (const [path, source] of readStagedSources(files)) {
    const { violations } = analyzePropertyBudgetSource(path, source);
    if (violations.length > 0) violationsByFile.set(path, violations);
  }

  const evaluation = evaluatePropertyBudgetBaseline(violationsByFile, baseline);
  if (!evaluation.ok) {
    console.error(formatEvaluationFailure(evaluation));
    process.exitCode = 1;
    return;
  }

  console.log(`property budget lint passed (${files.length} staged test files scanned).`);
}

run();
