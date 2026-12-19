# Test impact

The `Test plan` job selects affected unit tests and Desktop E2E specs for
ordinary pull requests and verified fast-forward pushes to `main`. On
`main`, the planner may narrow any platform. Each push still gets its own
run and a daily run at 09:23 UTC exercises the full platform matrices. The required checks are the same jobs as before:
`Test` and `Desktop E2E`.

Every test runs when:

- the event is the daily scheduled run or a push to `releases/**`;
- the pull request has the `ci:full` label;
- the classifier or planner cannot verify the diff, in which case each job
  falls back to the full suite its platform runs for that event.

Platform-specific paths are split into `macos_native` and `windows_native` so
Windows-only PRs do not launch macOS runners and macOS-only PRs do not launch
Windows E2E. Outside `ci:full`, `schedule`, `releases/**`, and fallbacks:

- `Windows renderer + packages` is skipped because `desktop-renderer`,
  `desktop-renderer-node`, `shared`, and `messaging` have zero runtime
  `process.platform` or `os.platform()` reads (enforced by
  `scripts/ci/platform-test-scope.test.mjs`). Real-FS and Git tests in
  `owner-core` and Windows-sensitive `desktop-main` tests run in
  `Windows desktop-main`.
- macOS unit tests run only Darwin-native unit tests (`isMacosNativeUnitFile`,
  always with `PWRAGENT_REQUIRE_ACTOOL=1` and Xcode `actool 26` verification).
- macOS Desktop E2E runs Darwin-native specs (`macos-window-activation`,
  `visual-regression`, `get-started`, `smoke`, plus `federation-remote-window`
  when federation changes) for Darwin-native changes, `visual-regression` alone
  for renderer UI changes on `main`, and skips portable non-UI `main` pushes.
- Windows Desktop E2E runs the nine audited Windows-native specs in one lane
  when Windows-impacting paths change.

Documentation-only pull requests still skip the test jobs.

## iPhone changes

The classifier checks both sides of a rename. For changes confined to
`apps/ios/`, `scripts/connect-ios.test.mjs` and `scripts/connect-iphone.test.ts`,
the required `Test` check normally runs only the iPhone job. Documentation
and agent skills can accompany these edits. Before skipping workspace jobs,
the classifier checks the reported paths against the tested merge's
first-parent diff on PRs or the pushed commits' endpoint diff on `main`.
If verification fails, both job groups run. Explicit desktop requests
such as `ci:a11y` and `ci:windows-e2e` also keep workspace CI enabled.

The iPhone job runs the client and signing tests, bundles the simulator
fixture and builds an unsigned Release app on `macos-26`. Running the
[simulator test](../apps/ios/README.md) remains a local check. When workspace
Lint skips, the iPhone job runs syntax lint, the property-test budget and
the Codex storage check for the app and its test scripts.
Mixed changes run both the iPhone and workspace checks, as do changes to
the Safari bundle's shared modules, the shared Icon Composer package, the
CI workflow or the Xcode selection action.
Workspace dependency manifests always retain workspace coverage.

## Jobs

- `Install Dependencies`, `Setup Windows Dependencies`, and `Setup macOS
  Dependencies` run only when dependency manifests (`pnpm-lock.yaml`,
  `package.json`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `patches/**`) change
  or `full_platforms` is active. Otherwise downstream jobs start immediately
  and restore the shared cache directly.
- `Test plan` runs for pull requests and pushes to `main`. It writes
  `plan.json` to the `pr-test-impact-plan` artifact, per-platform Playwright
  test lists (`linux-e2e.txt`, `macos-e2e.txt`, `windows-e2e.txt`), a summary,
  and one lane inventory shared by the workflow matrices and the consolidated
  retry report.
- `Linux Desktop E2E (lane N of 6)` starts immediately on product PRs across
  six balanced lanes (`52:54:59:39:57:72`) without waiting on `Test plan`.
  Test-only PRs and `main` pushes use `Linux Desktop E2E (planned lane N)` so
  they can narrow to one lane or skip when no spec is affected.
- `Test (lane N of 6)` runs the selected Vitest files on Linux. A lane holds
  about 150 selected files, so a typical plan runs 1–3 lanes and a wide or full
  plan runs six balanced lanes. `apps/desktop/renderer-layout/` files are owned
  by the required `Renderer layout (Chromium)` job and do not force a full
  Vitest fallback. When the plan selects no unit test, no lane starts and the
  required `Test` check accepts the skip. The lane uses the same reporter,
  completion check and retry step as a full lane.
  `run-pr-test-impact.mjs` passes explicit specs to Vitest, which does not
  shard them, so it asks the configured sequencer for the lane's share. It
  fails a multi-lane plan whose lane received every selected file, and a lane
  where Vitest ran a different number of files than it was given. See
  [Narrowed lane timeouts](#narrowed-lane-timeouts).
- `Windows desktop-main` runs the affected Windows-sensitive unit tests in at
  most four Windows-duration-balanced lanes (`vitest.windows-ci.mts`) and falls
  back to all `desktop-main` shards when a plan is unavailable. `Windows renderer +
  packages` runs only under `full_platforms`.
- `macOS unit tests` runs Darwin-native unit tests on `macos_native` PRs and
  `main` pushes affecting Darwin-native code (and on non-Darwin `main` pushes
  runs directly edited Darwin-native tests, Vitest-impacted tests whose
  Darwin-only assertions skip on Linux, and the affected Unix bridge socket
  regression), and runs the full six-lane matrix under
  `full_platforms`.
- A narrowed Desktop E2E list runs in one lane on Linux, macOS, and Windows.
  Each platform's Playwright run evaluates its own skips. The verifier requires
  every listed file to be collected, including when all its tests intentionally
  skip. A required Linux or macOS lane can skip only when the classifier or the
  verified test plan selected no files there. Windows uses the four-lane matrix
  when `ci:windows-e2e`, `ci:full`, `ci:windows-shutdown-diagnostics`, or an
  over-budget/untimed spec list requires it.
- Windows Desktop E2E remains advisory.

A lane outside the plan does not appear as a missing slice in the retry
report.

## Diff provenance

For a PR, the planner verifies the GitHub file list against the event
commit SHAs and plans from the tested merge’s first-parent diff. The second
parent must be the event head. When GitHub advances the first parent past
the event base, or constructs a synthetic parent for a stack, the tested
patch must match the declared PR patch or match a clean three-way auto-merge
confirmed by `git merge-tree --write-tree --no-messages` against the tested
merge tree. An amended or ambiguous merge falls back to full testing.

For `main`, the planner verifies that the runner checked out the event’s
`after` SHA and that the push was a fast-forward from `before`. It uses the
entire tree diff between those SHAs, including when one push includes
multiple commits. Forced or unverifiable pushes run the full suites on all
platforms.

## Vitest selection

Vitest's related-file resolver decides which test files a changed module
affects. It follows static imports and literal dynamic imports, honors
`vi.mock`, and selects a whole project when a setup file, snapshot serializer
or environment reaches the change. The plan adds four rules.

- **String references.** A changed file with no import edge selects the tests
  that reach a module naming it: by basename, such as a budget JSON or a
  script that a test spawns, and for code also by module path. A changed
  module also selects the tests behind any file that names it and contains a
  computed `import()` or `require()`. For stylesheets directly under
  `apps/desktop/src/renderer/src/styles/`, the plan also selects tests that
  reach a file which names the stylesheet and uses `readFile` or
  `readFileSync`, even when Vitest finds import edges.
- **Type-only modules.** A module that emits no JavaScript has no runtime
  edge and selects nothing. Typecheck still covers it in `Lint`.
- **Always-run tests.** A test, or test helper, that lists directories can
  read a file that nothing imports. Every plan includes those tests (79 of
  2,308 files on 2026-11-20), including recursive scans starting outside
  `apps/desktop/e2e/`.
- **Tests that run source outside the graph.** A test that bundles source
  with esbuild or Vite, starts a worker, or runs a TypeScript loader executes
  modules that Vitest never links to it. Those tests, and the tests behind a
  helper that imports a bundler, run whenever a file that is not a test input
  changes (36 files on 2026-11-20). `headless-host.boot.oracle.test.ts`
  bundles the headless entry this way. PR #3809 changed main-process modules
  and had to update that test, which no import edge linked to them.

A deleted file selects nothing by itself: an unchanged importer fails
resolution, and a changed importer is in the diff. Deletion selects the full
suite when another file can now answer the same import (`name.js` beside a
deleted `name.ts`, an `index` file, or a `__mocks__` entry).

The Linux Desktop E2E lanes never run `a11y.spec.ts`; the `Linux Desktop
a11y` job does. A narrowed plan that selects it removes it from the lane's
specs and publishes `e2e_a11y=true`, which starts that job. When the
accessibility spec is the only selection, the ordinary Linux lane is skipped.
Windows and macOS keep it in their native selection on `main`. See
[accessibility audit on PRs](../.github/workflows/README.md#accessibility-audit-on-prs).

The full suite runs for:

- dependency metadata, package-manager configuration, patches, CI, and test
  or build configuration;
- native or platform-only inputs;
- a changed file that contains a computed import or `createRequire`;
- an unresolved static import or a transform error anywhere in the graph;
- a changed module that no test reaches, and a data or script file that no
  module names;
- a planner error.

## Playwright selection

Playwright launches the built application. No recorded map says which specs
execute a given product module, so a diff that touches product code selects
the full suite. A diff confined to unit-test inputs and `apps/desktop/e2e/`
narrows to:

- each edited spec;
- the specs that Playwright's `--only-changed` reports, from the imports it
  tracks while loading test files;
- the specs that name a changed file in a string, directly or through other
  harness files. Several queue drivers are bundled or spawned by path, which
  Playwright does not record. Changing
  `src/main/__tests__/fixtures/owner-conformance-codex-transport.ts` affects
  four queue specs this way and none through tracked imports.

A unit-test input narrows only when everything that imports it, through any
chain, is itself a test input. Global setup and teardown, any helper that the
Playwright config names, a deleted harness file, a harness file that no file
names, and a non-module input such as an image or recorded fixture select the
full suite. Unrepresentable paths and selections wider than one lane
(a quarter of the inventory) also widen the plan.

## Linux Desktop E2E shadow report

Ordinary same-repository PRs against `main` can get a shadow report for an
edit confined to the renderer's image-animation detector. The planner
compares the verified merge to its tested base, checks that the edit stays
inside the function body, and confirms Playwright collects all five proposed
replay specs. Companion changes must be test-only in Vitest and yield an
empty selection under the existing Playwright dependency checks. Those
checks cover tracked imports across the mixed diff and references to the
companions in the harness. CI runs its existing plan and checks.

The **Consolidate test retries** summary compares the proposed list to the
actual full Linux Desktop E2E results. It reports omitted case counts, time
spent executing those cases, and whether an omitted failure reproduced on
retry. Incomplete results are excluded from the time estimate. The
`linux-e2e-shadow-<attempt>` artifact includes exact failing case names.

Use one authenticated GitHub CLI command to roll up first-attempt artifacts
since the rollout date. Pass that date as `YYYY-MM-DD`.

```sh
node scripts/ci/report-linux-e2e-shadow.mjs rollup pwrdrvr/PwrAgent YYYY-MM-DD
```

The rollup shows how many distinct eligible PRs were observed, how many
complete runs had failures, and which failures the proposal would miss.
It also reports the sample count and omitted test time for complete runs
with zero initial failures.
Use green runs to measure omitted work and known regressions or observed
failures to measure coverage. Omitted test time excludes job setup and does
not predict the workflow's elapsed time. Review those results before
proposing any change to the actual schedule.

## Known blind spots

- A test that launches a subprocess can execute a file that nothing imports
  or names. The plan recognizes bundlers, workers and TypeScript loaders by
  their text; a test that reaches source another way is not recognized.
- A narrowed run does not exercise how the full suite is sharded. PR #4004
  split a large test file, and one full Linux lane then failed 22 tests, 21
  of them on the 5-second timeout, until the lane costs were rebalanced.
- A computed import in an unchanged file is found only when that file names
  the changed module in a string.
- The plan is computed on Linux. A Windows lane reports, and skips, a
  selected file that Windows does not collect; it cannot add a test that only
  Windows collects.
- A pull request no longer runs the tests its plan leaves out, so a miss
  shows first on the push to `main`, where every test runs.
- Application code reached only through Electron, such as the preload entry,
  has no unit owner, and any change to product code runs every spec.

## Evidence

Replaying the 297 code-impacting commits that reached `main` before
2026-11-20 against the graph of that day, with files since removed left out:

| | Count |
| --- | --- |
| Commits with a narrowed Vitest plan | 208 (70%) |
| Median share of test files, narrowed plans | 12% |
| Commits selecting at most 10% of test files | 80 (27%) |
| Commits selecting at most 20% of test files | 134 (45%) |
| Median share of test files, all commits | 31% |
| Commits with a narrowed Playwright plan | 37 (12%) |
| Of those, commits selecting no spec | 31 |

This replay measures selection size. It cannot measure misses, because the
commits it replays passed.

Misses were measured against the 77 red PR runs with a Linux test failure
between 2026-11-16 and 2026-11-20: 750 failure records, planned from each
run's changed files on the graph of 2026-11-20.

| Failure records | Count | Full plan | Narrowed, selected | Narrowed, not selected |
| --- | --- | --- | --- | --- |
| Unit, failed again on retry | 92 | 18 | 74 | 0 |
| Unit, no retry result | 606 | 359 | 228 | 19 |
| Unit, passed on retry | 34 | 10 | 9 | 15 |
| E2E, failed again on retry | 13 | 13 | 0 | 0 |
| E2E, passed on retry | 5 | 5 | 0 | 0 |

The 19 records with no retry result come from two runs. Eighteen are from
the PR #4004 lane described above. One is a renderer test that timed out
on a diff of two main-process tests and was fixed in the test itself. Before
the rule for tests that run source outside the graph, a twentieth record was
a real miss: the PR #3809 failure. Ten of the 15 that passed on retry are one
case in `build-mcp-ipc-relay.oracle.test.mjs`, in ten different runs.

The graph is that day's, not each run's, so a dependency that has since
changed can hide or invent a miss.
[OpenClaw's reported figures](https://vincent.build/openclaw-ci-cost-reduction/)
come from a different workload and are not a controlled test of a selector.

## Narrowed lane timeouts

Vitest 5.1.1 (#4840, merged 2026-11-30 19:44 UTC) stopped applying `--shard`
to the explicit specs that `run-pr-test-impact.mjs` passes to
`runTestSpecifications`. Every lane of a multi-lane narrowed plan then ran
the whole selection until #4861 (21:09 UTC) asked the sequencer for the
lane's share. One-lane plans and full `--shard` lanes were unaffected.

PR #4858 shows the effect. Its plan selected 705 of 3,011 files in four lanes
([run 46504523844](https://github.com/pwrdrvr/PwrAgent/actions/runs/46504523844)),
and each lane's Vitest summary counted all 705. Lanes 1 and 4 hit the
ten-minute step timeout while still passing tests, and lanes 2 and 3
took 563s and 585s. The rerun
([46507489600](https://github.com/pwrdrvr/PwrAgent/actions/runs/46507489600),
707 files) timed out on lanes 2, 3 and 4. After #4861 the same PR
([46514143056](https://github.com/pwrdrvr/PwrAgent/actions/runs/46514143056),
708 files in five lanes) ran 144, 147, 151, 137 and 129 files per lane in
125s to 170s, and lane 4's flaky failure passed on retry.

Linux unit `Test` steps from runs created between 2026-11-29 and 2026-11-30
23:00 UTC:

| Period | Lane steps | Median | Max | Timed out (600s) |
| --- | ---: | ---: | ---: | ---: |
| Before #4840, PR, 4 lanes | 916 | 286s | 494s | 0 |
| Before #4840, `main` push, 4 lanes | 354 | 228s | 612s | 1 |
| Between #4840 and #4861, PR, 4 lanes | 82 | 410s | 613s | 24 |
| Between #4840 and #4861, PR, 6 lanes | 37 | 284s | 597s | 0 |
| After #4861, PR and push, 6 lanes | 90 | 163s / 138s | 319s | 0 |

The one earlier timeout is `main` run 46316729004 lane 1, a full `--shard`
lane: the runner-speed case in
[Linux unit allocation](linux-unit-sharding.md#runner-speed-evidence-and-lane-count).
These are cross-runner wall times without CPU model telemetry. The
attribution rests on the per-lane file counts, which do not depend on the
runner, and the step timeout itself was not changed.

The lane now fails before running any test when a multi-lane plan gives it
every selected file, and fails after the run when Vitest ran a different
number of files than the lane was given. A timed-out step leaves the
reporter's `running` report, so the retry step lists the failed tests and
unfinished modules instead of `ENOENT`.
