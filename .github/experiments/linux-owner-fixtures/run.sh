set -euo pipefail
experiment=.github/experiments/linux-owner-fixtures
out="$PWD/.local/lane1-experiment"
mkdir -p "$out" .local/ci/pr-test-impact .local/ci/retry
cp "$experiment/plan.json" .local/ci/pr-test-impact/plan.json
node --input-type=module -e '
  import os from "node:os";
  import fs from "node:fs";
  const data = { order: process.env.ORDER, model: os.cpus()[0]?.model, workers: os.availableParallelism(), release: os.release(), node: process.version, seed: 504124109 };
  console.log(data);
  fs.writeFileSync(process.argv[1], JSON.stringify(data));
  if (data.workers !== 4 || data.node !== "v24.22.1") process.exitCode = 1;
' "$out/runner.json"
sha256sum "$experiment/plan.json" > "$out/plan.sha256"
git rev-parse HEAD > "$out/experiment-head"
# Inject the same generator seed into every project's setup. CI's original
# sequencing uses the lane's normal sort (no shuffle).
python3 - <<'PY'
from pathlib import Path
file = Path("vitest.linux-ci.mts")
text = file.read_text()
text = text.replace("export default mergeConfig(workspace, {", """for (const project of workspace.test?.projects ?? []) {
  if (typeof project === "object" && project.test) {
    project.test.setupFiles = [".github/experiments/linux-owner-fixtures/seed.ts", ...(Array.isArray(project.test.setupFiles) ? project.test.setupFiles : project.test.setupFiles ? [project.test.setupFiles] : [])];
  }
}
export default mergeConfig(workspace, {""")
file.write_text(text)
PY
files=(apps/desktop/src/main/__tests__/{owner-conformance,gitlab-stack-publish,automatic-command-reducer,backend-registry-token-miser}.test.ts
       apps/desktop/src/main/__tests__/navigation-stack-git-reuse.property.test.ts)
expected="$experiment/expected-files.tsv"
if [ -f "$experiment/focus" ]; then
  printf '%s\tdesktop-main\n' "${files[@]}" | sort > "$out/expected-files.tsv"
  expected="$out/expected-files.tsv"
fi
run_focus() {
  pnpm exec vitest run --config vitest.linux-ci.mts --maxWorkers=4 --reporter=default --reporter=./scripts/ci/vitest-ci-reporter.mjs "${files[@]}"
}
variants=(baseline candidate)
if [ "$ORDER" = candidate-first ]; then variants=(candidate baseline); fi
if [ ! -f "$experiment/candidate.patch" ]; then variants=(baseline); fi
for variant in "${variants[@]}"; do
  if [ "$variant" = candidate ]; then git apply "$experiment/candidate.patch"; fi
  # Vitest's duration cache otherwise changes the file order of the second arm.
  rm -rf node_modules/.vite/vitest node_modules/.cache/vitest
  export PWRAGENT_CI_TEST_REPORT="$out/$variant.json"
  export PWRAGENT_NATIVE_ORACLE_LINKED_INPUT_PROFILE="$out/$variant-native-relay.jsonl"
  set +e
  if [ -f "$experiment/focus" ]; then
    /usr/bin/time -f %e -o "$out/$variant.wall" pnpm exec vitest run --config vitest.linux-ci.mts --maxWorkers=4 --reporter=default --reporter=./scripts/ci/vitest-ci-reporter.mjs "${files[@]}" > "$out/$variant.log" 2>&1
  else
    /usr/bin/time -f %e -o "$out/$variant.wall" pnpm exec node scripts/ci/run-pr-test-impact.mjs unit linux 1 > "$out/$variant.log" 2>&1
  fi
  status=$?
  set -e
  echo "$status" > "$out/$variant.status"
  tail -30 "$out/$variant.log"
  jq -e '.complete and .shutdownComplete and .unhandledErrors == 0' "$out/$variant.json"
  jq -r '.suites[] | [(.file | sub("^" + env.GITHUB_WORKSPACE + "/";"")),.project] | @tsv' "$out/$variant.json" | sort > "$out/$variant.files"
  diff -u "$expected" "$out/$variant.files"
  jq -r '.suites[]|.file as $f|.project as $p|.tests[]|[($f|sub("^" + env.GITHUB_WORKSPACE + "/";"")),$p,.name,.mode]|@tsv' "$out/$variant.json" | sort > "$out/$variant.inventory"
  jq -r '[.suites[].tests[].state] | group_by(.)[] | [(.[0]),length] | @tsv' "$out/$variant.json" | tee "$out/$variant.counts"
  if [ -f "$experiment/candidate.patch" ]; then
    python3 "$experiment/instrument.py" install
    export PWRAGENT_CI_TEST_REPORT="$out/$variant-profile.json"
    export PWRAGENT_LANE1_PHASES="$out/$variant-phases.jsonl"
    export GIT_TRACE2_EVENT="$out/$variant-git.jsonl"
    set +e
    run_focus > "$out/$variant-profile.log" 2>&1
    status=$?
    set -e
    echo "$status" > "$out/$variant-profile.status"
    unset PWRAGENT_LANE1_PHASES GIT_TRACE2_EVENT
    python3 "$experiment/instrument.py" restore
    tail -22 "$out/$variant-profile.log"
    jq -e '.complete and .shutdownComplete and .unhandledErrors == 0' "$out/$variant-profile.json"
  fi
  if [ "$variant" = candidate ]; then git apply -R "$experiment/candidate.patch"; fi
done
if [ -f "$out/candidate.inventory" ]; then
  rg -v 'drains a timed-out desktop owner before the next fixture replaces its state' "$out/candidate.inventory" > "$out/candidate-shared.inventory"
  diff -u "$out/baseline.inventory" "$out/candidate-shared.inventory"
fi
