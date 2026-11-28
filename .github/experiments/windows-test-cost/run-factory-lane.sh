#!/usr/bin/env bash
set -euo pipefail

variant=$1
scripts=.github/experiments/windows-test-cost
patch="$scripts/factory-fixture.patch"
destination="$RUNNER_TEMP/windows-factory-lane-pair/$variant"
case "$variant" in
  baseline) ;;
  seed-reuse)
    git apply "$patch"
    trap 'git apply --reverse "$patch"' EXIT
    ;;
  *) printf 'Unknown variant %s\n' "$variant" >&2; exit 2 ;;
esac

mkdir -p "$destination" .local/ci/pr-test-impact .local/ci/retry
cp "$scripts/original-plan.json" .local/ci/pr-test-impact/plan.json
report=.local/ci/retry/unit-first.json
rm -f "$report"
export PWRAGENT_CI_TEST_REPORT="$(cygpath -am "$PWD/$report")"

echo "Factory lane variant $variant"
test_exit=0
pnpm exec node scripts/ci/run-pr-test-impact.mjs unit windows-main 3 || test_exit=$?
if [[ -f "$report" ]]; then cp "$report" "$destination/first.json"; fi
exit "$test_exit"
