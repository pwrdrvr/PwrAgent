#!/bin/bash
set -euo pipefail

out="$RUNNER_TEMP/macos-lane3"
mkdir -p "$out"
node --input-type=module -e '
  import os from "node:os";
  console.log(JSON.stringify({
    model: os.cpus()[0]?.model, workers: os.availableParallelism(),
    release: os.release(), node: process.version, image: process.env.ImageVersion,
  }));
' | tee "$out/runner.json"
pnpm --version
xcrun actool --version

variants=(baseline merge)
if [[ "$ORDER" == merge-first ]]; then
  variants=(merge baseline)
fi
for variant in "${variants[@]}"; do
  sha="$BASELINE"
  if [[ "$variant" == merge ]]; then sha="$MERGE"; fi
  git switch --detach "$sha"
  git log -1 --format='%H %P'
  git diff --exit-code --quiet
  git diff --cached --exit-code --quiet
  dir="$out/$variant"
  mkdir -p "$dir" .local/ci/retry
  export PWRAGENT_CI_TEST_REPORT="$PWD/.local/ci/retry/unit-first.json"
  export PWRAGENT_NATIVE_ORACLE_PROFILE="$PWD/.local/ci/native-relay-profile.jsonl"

  first=0
  pnpm exec vitest run --config vitest.macos-ci.mts --shard=3/4 \
    --reporter=default --reporter=json --reporter=./scripts/ci/vitest-ci-reporter.mjs \
    --outputFile=.local/ci/macos-unit-results.json > "$dir/first.log" 2>&1 || first=$?
  followup=0
  if [[ "$first" == 0 ]]; then
    node scripts/ci/run-retry-failures.mjs unit-verify > "$dir/followup.log" 2>&1 || followup=$?
  else
    pnpm exec node scripts/ci/run-retry-failures.mjs unit > "$dir/followup.log" 2>&1 || followup=$?
  fi
  printf '%s %s full-exit=%s followup-exit=%s\n' "$variant" "$sha" "$first" "$followup" | tee "$dir/status"
  mv .local/ci/retry "$dir/retry"
  for file in .local/ci/macos-unit-results.json .local/ci/native-relay-profile.jsonl; do
    if [[ -f "$file" ]]; then mv "$file" "$dir/"; fi
  done
  grep -E 'Test Files|Tests |(shell-environment-hydration.integration|check-signing-input).*(failed|skipped|:[0-9])' "$dir/first.log" "$dir/followup.log" | tail -25 || true
done

node --input-type=module - "$out" <<'JS' | tee "$out/inventory.json"
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

const out = process.argv[2];
const checks = ["baseline", "merge"].map((variant) => {
  const report = JSON.parse(readFileSync(`${out}/${variant}/retry/unit-first.json`, "utf8"));
  if (!report.complete || !report.shutdownComplete || report.unhandledErrors) {
    throw new Error(`Incomplete lane for ${variant}`);
  }
  const inventory = [];
  const outcomes = {};
  const failures = [];
  for (const suite of report.suites) {
    for (const test of suite.tests) {
      const file = relative(process.cwd(), suite.file);
      inventory.push(JSON.stringify([suite.project, file, test.name, test.mode]));
      outcomes[test.state] = (outcomes[test.state] ?? 0) + 1;
      if (test.state === "failed") failures.push([file, test.name, test.failure?.message]);
    }
  }
  const digest = createHash("sha256").update(inventory.sort().join("\n")).digest("hex");
  return { variant, count: inventory.length, digest, outcomes, failures };
});
console.log(JSON.stringify(checks, null, 2));
if (checks[0].digest !== checks[1].digest) process.exitCode = 1;
JS
