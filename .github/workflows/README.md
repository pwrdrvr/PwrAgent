# GitHub Actions Labels

Some PR labels intentionally alter workflow behavior. Keep label names
namespaced with `ci:` when they start, skip, or narrow CI work.

| Label | Workflow | Effect |
|---|---|---|
| `ci:full` | `ci.yml` | Runs every unit test and Desktop E2E spec on a PR, where the test plan would otherwise select the affected ones, and runs the full macOS unit tests, macOS Desktop E2E, Windows renderer+packages, and Windows Desktop E2E matrices. Without it, PRs run native-scoped macOS or Windows lanes only when a platform-specific path changes and the required `Desktop E2E` check accepts skipped macOS lanes; verified `main` pushes run native-scoped macOS/Windows suites for affected changes, while releases and the daily run exercise the full matrices. The classifier reads labels live, so after adding the label use **Re-run all jobs** or push. **Re-run failed jobs** does not rerun the succeeded classifier, so it does not pick the label up. See [cross-platform jobs on PRs](#cross-platform-jobs-on-prs). |
| `ci:a11y` | `ci.yml` | Runs the accessibility audit (`apps/desktop/e2e/a11y.spec.ts`) on a PR, in the `Linux Desktop a11y` job's two lanes. Without it, a PR skips that job unless `ci:full` is present, the PR changes `a11y.spec.ts`, or a narrowed test plan selects the spec. It runs on release pushes, the daily run, and `main` pushes touching renderer UI, `a11y.spec.ts`, or `pnpm-lock.yaml`. Like `ci:full`, the classifier reads it live, so after adding it use **Re-run all jobs** or push. See [accessibility audit on PRs](#accessibility-audit-on-prs). |
| `ci:windows-e2e` | `ci.yml` | Runs all four `Windows Desktop E2E` lanes on a PR without enabling macOS unit/E2E (`ci:full`) or the three-sample native diagnostic capture (`ci:windows-shutdown-diagnostics`). Without it, a PR runs one native-scoped Windows Desktop E2E lane when a Windows-specific path changes or when the test plan narrows E2E to affected specs, and skips full Windows Desktop E2E on ordinary product PRs unless `ci:full` or `ci:windows-shutdown-diagnostics` is present. The classifier reads it live, so after adding it use **Re-run all jobs** or push. |
| `ci:scaling-audit` | `scaling-audit.yml` | Compares pinned PR base and head on Linux. Adding the label starts the audit. Opening, reopening and pushing the labeled PR also run it. Runs navigation/SQLite, completion/Stop, held Auto-fix, Pricing with stored monitors and Token Miser metadata/live gates, ordinary turns before opening Pricing, Federation, stream/reopen counters, 1/10/20 interleaved tool-output and assistant streams, and 37 matched properties × 25 cases per revision. Reports increases in deterministic work and uploads JSON and a job summary. Historical sweeps, auxiliary probes and native paint are local controls. [Replay instructions](../../.agents/skills/pwragent-profile-scaling/SKILL.md). |
| `ci:benchmark-checks` | `check-performance.yml` | Compares base and PR syntax lint, typed lint and typecheck on one GitHub-hosted `macos-26` runner. Records three paired samples, runner/hardware identity and system load. Adding this label starts the benchmark. |
| `ci:build-preview` | `preview-build.yml` | Builds an ad-hoc signed, unnotarized macOS preview DMG and uploads it as a workflow artifact. Use for PRs that change release packaging, installer assets, or desktop distribution behavior. |
| `ci:windows-package` | `ci.yml` | Builds the unsigned Windows NSIS installer (`release.mjs --win`) and uploads it as a workflow artifact. Off by default — the normal Windows CI job is build + test only. Adding the label alone does not start CI; add it before opening the PR, rerun CI, or push a commit after adding it. The release workflow (`release.yml`) builds the Windows installer automatically on version tags. |
| `ci:windows-shutdown-diagnostics` | `ci.yml` | Runs three full Windows Desktop E2E samples across the usual four lanes, with signed Handle/CDB tools, native process and pipe observation, and bounded native stack captures. Default CI runs one sample across four lanes with ordinary shutdown reports. No PDBs are downloaded. Adding the label alone does not start CI; add it before opening the PR, rerun CI, or push a commit after adding it. See [shutdown diagnostics](../../docs/playwright-worker-shutdown-diagnostics.md#opt-in-hosted-windows-pipe-evidence). |
| `ci:windows-shutdown-diagnostics` | `windows-native-quit-repro.yml` | Separately compares fresh stock-Electron profiles beside the checkout and under the OS temp directory: 25 per location and quit mode, with and without session preparation. Records storage volume/device, native identity, pipe and stack evidence under the existing capture limits. It stops on the first abnormal case. Adding this label starts the probe; opening, reopening, or pushing the labeled PR also starts it. Manual dispatch is available. |
| `ci:linux-packages` | `linux-packaging.yml` | Builds and smoke-tests x64 and arm64 Linux packages for same-repository PRs. Off by default on PRs. Adding this label starts packaging; pushes and reopens rerun it while the label remains. Adding another label does not rerun it. There is no changed-path filter. Pushes to `main` do not start this workflow. Manual dispatch remains available, and the release workflow (`release.yml`) still packages Linux automatically on version tags. |

If you add another label-influenced workflow path, document it here in the same
change as the workflow update.

## Cross-platform jobs on PRs

PRs run Lint, Build, the affected Linux unit and E2E tests, Windows verify
and the affected Windows unit tests. A selected E2E list also runs on
Windows. Ordinary PRs leave full macOS and Windows E2E to `main`. Use
`ci:full` to exercise all suites on a PR. Native inputs, platform-specific
specs, and unverifiable classifier results still run every platform.

Each push to `main` retains a separate run. A verified fast-forward can
narrow unit suites and test-only E2E across all platforms. Product changes
still run full Desktop E2E across all platforms. Release pushes and the
daily `main` run use the full matrices. See [test impact](../../docs/pr-test-impact.md).

Measured over 1,000 CI runs from 2026-11-04 to 2026-11-11 (789 PR, 211 push):

| Job family | Runner minutes per day on PRs | Failed PR runs | PR runs where it was the only E2E failure |
|---|---|---|---|
| macOS Desktop E2E (4 lanes) | ~4,200 | 3.5% | 2 of 657 |
| macOS unit tests (4 lanes) | ~2,900 | 12.5% (not a required check) | n/a |
| Windows Desktop E2E (4 lanes, advisory) | ~3,500 | 10.0% (not a required check) | n/a |

Over the same week, `main` pushes still caught three macOS-only E2E failures,
so a macOS break lands on `main` and is caught there instead of on the PR.

## Accessibility audit on PRs

`a11y.spec.ts` audits every surface in all eleven shipped appearances. On
Linux it costs about 376 seconds of test time, more than any Desktop E2E lane;
that is the median of three main runs in November 2026. It runs in its own job,
`Linux Desktop a11y (lane N of 2)`, and the Linux Desktop E2E lanes never
collect it. Its regressions are contrast, focus and role failures that `main`
reports on the next push, so pull requests skip the job unless:

- the PR has `ci:a11y` or `ci:full`;
- it changes `apps/desktop/e2e/a11y.spec.ts`;
- a narrowed test plan selects the spec, for example after a change to a
  fixture it uses;
- the cross-platform jobs run, which also covers a failed label or file lookup.

The required `Desktop E2E` check accepts the skipped job only in that case.
macOS and Windows Desktop E2E keep the audit in their own lanes. Before
changing an audited surface or theme tokens, add `ci:a11y` or run the audit
locally (see [accessibility](../../apps/desktop/docs/accessibility.md#accessibility)).

## Consolidated test retry report

Each code-impacting CI run uploads `ci-flake-report-<attempt>`, containing one
`flake-report.json` for all unit and desktop E2E lanes on Linux, macOS, and
Windows. Download that single artifact from the workflow run to inspect test
IDs and names, platform, lane, diagnostic sample, initial completion, and each
failed test's observed retry outcome. `recovered` means the individual test
reported its expected outcome on retry; `failed` means it failed again, and
`unknown` includes missing, skipped, interrupted, or ambiguous retry results.
The slice's job and step outcomes give the surrounding result; a recovered test
alone does not mean the entire job passed.

The report lists absent slices separately and marks an absent or incomplete
first report; neither is a clean test run. Counts reflect only received
reports, so missing or incomplete slices may contain unreported failures.
Platforms the classifier skipped on a PR are listed under `notRun` and are not
counted as missing. A workflow cancelled before consolidation may not produce the artifact. Every
run attempt has its own artifact: a partial job rerun may leave other slices
missing in that attempt. Compact per-slice artifacts are retained for seven
days, and the consolidated artifact for 30 days. Existing detailed retry and
Playwright artifacts remain available for diagnosis.

The detailed unit retry JSON includes the first error for each failed test,
with a message capped at 1 KiB, a diff excerpt capped at 4 KiB, and the first
stack location when available. The unit step logs those details for the first
20 failures as Vitest reports them, so they are visible if the step times out
before Vitest can print its final summary or write the report.

### macOS E2E retry and the shutdown circuit

macOS Desktop E2E lanes run an Electron shutdown circuit: one abnormal close
(a close of 4 s or more, or one the harness had to force-kill) is tolerated,
and a second consecutive one stops the lane. The in-lane retry continues that
circuit rather than starting a new one. `run-retry-failures.mjs e2e-prepare`
writes the first attempt's `electron-shutdown-circuit.json` to
`.local/ci/retry/e2e-shutdown-circuit-seed.json`, and the retry step passes it
as `PWRAGENT_E2E_SHUTDOWN_CIRCUIT_SEED_FILE`. Global setup restores it after
Playwright clears `test-results/`, so one more abnormal close in the retry
trips the circuit. A missing or open seed fails the retry's setup.

The retry is refused when the circuit is open, or when the current run of
abnormal closes includes a force-kill. A slow close finished its graceful
shutdown; a force-kill means Electron ignored it until its process tree was
killed, which can leave the runner unfit for another launch. A healthy close
ends the run, so an earlier force-kill followed by a healthy close does not
block the retry.

## Model request impact

The Linux Lint job measures outbound model request bodies for Codex, Claude,
Antigravity and additional ACP agents including OpenCode. It starts the pinned agent runtimes through PwrAgent's
normal thread and turn entry points. Local fake model endpoints answer the
first turn and a follow-up with synthetic responses. No provider login or
real credential is needed. The artifact contains only byte and call counts.

The job summary also reports how many bytes from two generated 20 KiB
`AGENTS.md` files reach the first conversation request. The thread starts
in the child of a temporary Git project. Each rule has a unique label so
the test detects truncation and duplicate delivery. A separate Claude case
adds `CLAUDE.md` symlinks at both levels. The empty-workspace and 240-tool
budgets run separately from this fixture.

The check budgets each provider's total request body bytes, number of
model calls, primary request body, input and history, instructions, and tools.
The primary request is the largest request for the conversation turn. Instruction
bytes cover system fields and system or developer messages. Instructions
embedded in a user message count toward input and history. Title requests from
PwrAgent and the harness are measured separately and excluded from the
conversation budgets.

The same job configures three fake MCP connections with 80 tools each. It
measures the first turn and follow-up with the catalog configured. It checks
that fixture schemas stay out of both turns on Codex, Claude, Antigravity
and OpenCode. Antigravity and OpenCode use the managed gateway. OpenCode
runs `moonshotai/kimi-k3` and `deepseek-v4.1-flash-fast` through separate
loopback Chat Completions endpoints. Each request must select the configured
model and preserve earlier assistant replies, tool calls and interleaved
`reasoning_content`. The tests also discover and read the PwrAgent guide.

Both OpenCode models have the following conversation budgets in UTF-8 bytes.

| Scenario | Request ceilings | Tool definition ceiling | Calls |
| --- | --- | ---: | ---: |
| 240 tools, first turn and follow-up | 44,000 and 45,000 | 30,000 | 1 each |
| Search and invoke | 138,000 total, 47,000 largest, 94,000 continuations | 33,000 | 3 including 2 continuations |
| First, search A, follow-up, search B, reuse A | 50,000 / 54,000 / 55,000 / 59,000 / 60,000 per request | 42,000 | 1 / 3 / 1 / 3 / 2 |

The five-turn table keeps the generic OpenCode fixture and standalone Kimi
Code ACP as separate routes. MCP artifact version 6 identifies each model
by harness and model in both catalog and tool-use rows. Historical Codex
Kimi results do not supply OpenCode deltas. Five-turn JSONL rows use
version 1 for the legacy Codex routes and version 2 for the OpenCode
routes. All rows in an artifact must share a version so partial runs
report missing cases against the correct set of models.

Scripted model replies drive discovery and one approved MCP call through each
catalog route. The Antigravity gateway case also checks schema validation
and an approval denial. The tests compare the invocation arguments at the model endpoint and stdio fixture
and confirm the matching results reach the model. Separate ceilings cover the
total turn, the largest conversation request, peak tool definition bytes,
continuation bytes, and number of model calls. Peak tool definition bytes
include schema-bearing discovery results. Continuations are model requests after
tool results and exclude title generation.

The job uploads `model-request-results-attempt-N` for the default case,
`model-request-mcp-results-attempt-N` for the large catalog and tool-use cases,
`model-request-five-turn-results-attempt-N` for the ten-route table, and
`federation-hydration-results-attempt-N` for the federated transcript hydration
budgets (`apps/desktop/src/main/__tests__/federation-transcript-hydration-budget.test.ts`,
measuring decoded and gzip wire sizes across every supported ACP provider,
Codex, and Claude for initial reads and revisits).
Completed MCP cases and budget violations remain visible when another case
fails. The trusted publisher on `main` updates one numeric report per PR,
including stacked PRs. Runs without a GitHub PR association must identify the
tested base before the publisher writes a comment. The report uses the first
parent of the tested merge as its baseline
when a successful `main` run has that measurement. Otherwise it uses a recent
successful `main` push. The report identifies missing cases and historical
measurements. Conversation totals and ceilings include continuations. A
collapsed section shows bytes and calls from native and PwrAgent title
generation. Total-byte and call deltas require matching title accounting.
Catalog deltas span Antigravity routes. Scripted tool-use deltas require the
same route in both runs. Docs-only PRs that skip Lint have no measurements.

For just the OpenCode routes, set `PWRAGENT_MODEL_BENCH_OPENCODE` to the
native OpenCode 1.19.6 executable under the OS temp directory and run
`pnpm test apps/desktop/src/main/__tests__/model-request-size.test.ts --maxWorkers=4 -t acp:opencode`.
Set `PWRAGENT_MODEL_BENCH_WIRE_RESULT` to a new JSONL path for five-turn
measurements. `PWRAGENT_MODEL_BENCH_KIMI` selects standalone Kimi Code.

For the full catalog run, also set `PWRAGENT_MODEL_BENCH_CODEX` and `PWRAGENT_MODEL_BENCH_AGY`
to the pinned executables in the OS temp directory. Use the full Codex npm
installation so the executable can find its sibling `codex-code-mode-host`.
Then run `pnpm test apps/desktop/src/main/__tests__/model-request-size.test.ts --maxWorkers=2`.
The benchmark uses the workspace's pinned Claude SDK binary. Set
`PWRAGENT_MODEL_BENCH_RESULT` or `PWRAGENT_MODEL_BENCH_MCP_RESULT` to output files
to export the respective numeric results.

To check Codex with a retired `codex_tool_discovery = false` value, run the
benchmark with `-t 'legacy discovery off'`. The CI Codex pin verifies the frozen
catalog boundary. Set `PWRAGENT_MODEL_BENCH_REFRESH_CODEX` to a PwrAgent Codex
build that advertises `dynamicToolsResumeField` to verify replacement on
resume. Both check native discovery and a synthetic portable Code Mode provider.
The latter only checks Codex compatibility. Its bootstrap requires code and
wait, with an optional questions tool absent on stock 0.179.0. Set
`PWRAGENT_MODEL_BENCH_CODEX_DISCOVERY_RESULT` to a new local file to export
the startup and follow-up byte counts as JSON lines.

The model request lane also runs a separate Codex Code Mode handoff check.
Run `node scripts/probe-codex-handoff.mjs /absolute/path/to/codex` from the
repository root with the full Codex installation, including its Code Mode
host. CI pins `@openai/codex@0.180.0` separately because the 0.169.0 byte
benchmark client does not expose the modern retry argument. The driver
starts the real app-server outside the guarded Vitest
worker. It uses a temporary home, a loopback Responses provider, and a
disposable desktop registry with a mock Claude backend.

The check reads the generated `handoff_task` declaration and retry instructions
from `tools.tool_search`, then calls the returned function with one object.
Repeating the call and replaying the key through MCP metadata must return the
same child and start one turn. Changed arguments and conflicting keys must
fail before another child starts.

To measure the Codex agent-tool transport, set `PWRAGENT_MODEL_BENCH_CODEX` to the pinned executable and
`PWRAGENT_MODEL_BENCH_CODEX_TRANSPORT_RESULT` to a new JSONL file. Run the same test file with
`-t "over Dynamic Tools and MCP"`. GPT-5.5 uses fresh threads in one checkout in off/on/on/off order.
The output records the first conversation request in Unicode characters and UTF-8 bytes, tool definition bytes,
the discovery output and subsequent request bytes, and separate title-helper traffic. Each sample requires
the discovered tool to return the authored PwrAgent guide to the model.

Set `PWRAGENT_MODEL_BENCH_COMPARISON` to a new local file to also capture a
fresh turn and follow-up through PwrAgent and a fresh turn directly from each
CLI. Both paths use the same binary, model, first prompt, and synthetic starting
directory with fresh agent homes and no custom Agent instructions. Both Codex
runs use workspace-write with the noninteractive approval policy. The comparison
file includes the synthetic JSON request bodies and is written locally with
restricted permissions.
