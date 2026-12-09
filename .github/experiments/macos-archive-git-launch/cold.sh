set -euo pipefail
out="$RUNNER_TEMP/archive-evidence"
target=apps/desktop/src/main/__tests__/thread-archive-coordinator-integration.test.ts
second=direct
if [[ "$FIRST" == direct ]]; then
  second=shim
fi
status=0
for variant in "$FIRST" "$second"; do
  prefix="$out/cold-$variant"
  export PWRAGENT_ARCHIVE_GIT_VARIANT="$variant"
  export PWRAGENT_CI_TEST_REPORT="$prefix.report.json"
  export PWRAGENT_ARCHIVE_DIAGNOSTICS="$prefix"
  "$RUNNER_TEMP/watch-git" "$prefix.watch" > "$prefix.processes" &
  watcher_pid=$!
  pnpm exec vitest run --config vitest.macos-ci.mts "$target" \
    -t 'removes a real Git worktree|archives the managed worktree' \
    --reporter=default --reporter=./scripts/ci/vitest-ci-reporter.mjs || status=$?
  kill "$watcher_pid"
done
exit "$status"
