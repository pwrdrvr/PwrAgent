set -eu
experiment=.github/experiments/macos-stability
out="$PWD/.local/macos-stability-evidence"
mkdir -p "$out"
node --input-type=module -e '
  import os from "node:os";
  import fs from "node:fs";
  const info = { order: process.env.ORDER, model: os.cpus()[0]?.model, workers: os.availableParallelism(), release: os.release(), node: process.version };
  fs.writeFileSync(process.argv[1], JSON.stringify(info));
  console.log(info);
' "$out/runner.json"

sidebar=apps/desktop/src/main/__tests__/sidebar-checkout-launch-storm.property.test.ts
ipc=apps/desktop/src/main/__tests__/app-server-ipc.test.ts
sidebar_name='sidebar stack-checkout Git launch storm regressions and scaling model'
ipc_name='recovers polling and terminal ownership'

probe() {
  local variant=$1
  shift
  local status=0
  PWRAGENT_CI_TEST_REPORT="$out/$variant.json" \
    pnpm exec vitest run --config vitest.macos-ci.mts --project desktop-main \
      --reporter=default --reporter=./scripts/ci/vitest-ci-reporter.mjs "$@" \
      > "$out/$variant.log" 2>&1 || status=$?
  printf '%s\n' "$status" > "$out/$variant.exit"
  tail -n 40 "$out/$variant.log"
}

baseline() {
  probe baseline "$sidebar" "$ipc" -t "$sidebar_name|$ipc_name"
}
candidate() {
  git apply "$experiment/candidate.patch"
  probe candidate "$sidebar" "$ipc" -t "$sidebar_name|$ipc_name"
  git apply -R "$experiment/candidate.patch"
  test -z "$(git status --porcelain)"
}

if [ "$ORDER" = baseline-first ]; then
  baseline
  candidate
else
  candidate
  baseline
fi

git apply "$experiment/ordering-oracle.patch"
probe pre-fix-order-oracle "$ipc" -t "$ipc_name"
git apply -R "$experiment/ordering-oracle.patch"
test -z "$(git status --porcelain)"

node --input-type=module - "$out" <<'JS'
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
const directory = process.argv[2];
const inventory = [];
for (const variant of ["baseline", "candidate", "pre-fix-order-oracle"]) {
  const report = JSON.parse(readFileSync(path.join(directory, variant + ".json"), "utf8"));
  if (!report.complete || !report.shutdownComplete || report.unhandledErrors) throw new Error("Incomplete report for " + variant);
  const entries = report.suites.flatMap(({ file, tests }) => tests.map(({ name, state, mode }) => ({
    file: path.relative(process.cwd(), file), name, state, mode,
  })));
  const digest = (entries) => createHash("sha256").update(JSON.stringify(entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest("hex");
  inventory.push(digest(entries.map(({ file, name, mode }) => [file, name, mode])));
  console.log(variant, entries.reduce((counts, { state }) => ({ ...counts, [state]: (counts[state] ?? 0) + 1 }), {}), digest(entries.map(({ file, name, state, mode }) => [file, name, state, mode])));
}
if (inventory[0] !== inventory[1]) throw new Error("Baseline/candidate test inventory differs");
JS

test "$(cat "$out/candidate.exit")" = 0
test "$(cat "$out/pre-fix-order-oracle.exit")" = 1
grep -q 'AssertionError.*to deeply equal' "$out/pre-fix-order-oracle.log"
