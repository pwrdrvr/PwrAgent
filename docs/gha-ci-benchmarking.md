# GitHub Actions CI Benchmarking and Runner Variance

Standard GitHub-hosted runners do not provide homogeneous hardware across jobs. Comparing wall-clock durations from two independent CI runs without recording runner hardware, controlling execution order, and tracking hardware-independent work counters routinely produces phantom regressions and inflated speedups.

Read this reference before attributing a GitHub Actions (GHA) timing change to code, diagnosing a CI slowdown, or claiming a CI speedup in a pull request. Use the companion [GHA CI benchmarking skill](../.agents/skills/gha-ci-benchmarking/SKILL.md) to run a paired benchmark.

## Why single-run GHA wall-time comparisons mislead

GitHub Actions' default runner setup banner prints the cloud, region, worker ID, operating system, and runner image version, but it does **not** print the underlying CPU SKU or core count. Two jobs on the same runner label (`windows-latest`, `ubuntu-latest`, or `macos-26`) can land on materially different CPUs or differently loaded hosts, while an ordinary CI log gives no visible clue.

Three independent noise sources dominate naive GHA comparisons:

1. **Cross-runner CPU SKU variation** — standard `windows-latest` runners randomly land on different AMD EPYC generations that differ by ~20–35% on CPU- and process-heavy Vitest + Git workloads.
2. **Host contention and background noise** — even within a single OS image and commit, shared hypervisor contention and background OS services produce 1.2×–1.4× per-test swings across fresh VMs.
3. **Same-VM cold-start vs warm-cache ordering bias** — on a freshly booted VM, the first execution of a suite pays an OS page-cache and binary warm-up tax (~11–21s observed on `windows-latest`), so running `baseline` then `candidate` once on one VM overstates the candidate's speedup unless the reverse order is also run.

## Observed runner variance in this repository

The figures below are measured observations from PwrAgent CI runs. Attribution boundaries are noted explicitly where CPU SKU telemetry was or was not recorded.

### Windows (`windows-latest`): CPU SKU swings (`EPYC 7763` vs `EPYC 9V74`)

In [PR #4741](https://github.com/pwrdrvr/PwrAgent/pull/4741) (runs [46201714257](https://github.com/pwrdrvr/PwrAgent/actions/runs/46201714257) and [46211244201](https://github.com/pwrdrvr/PwrAgent/actions/runs/46211244201)), standard `windows-latest` runners (`os.availableParallelism() === 4`, Windows `10.0.26100`) landed on at least two distinct CPU SKUs:

- `AMD EPYC 7763 64-Core Processor` (slower)
- `AMD EPYC 9V74 80-Core Processor` (faster, roughly ~20–35% faster on CPU- and process-heavy Vitest + Git suites)

#### Same baseline commit, different runs

Running the identical baseline `archive-worktree-restart.test.ts` suite (`144/144` passed, identical SHA-256 inventory `92c4a9c8e8c4...`, identical `3,069` kernel `git` process starts):

- Run `46201714257` (baseline): `~266s` clean wall, `213.97s` in `exclusivePhaseMs.operation`.
- Run `46211244201` (baseline on `AMD EPYC 9V74`): `221.18s`–`224.61s` clean wall, `177.64s`–`178.66s` in `exclusivePhaseMs.operation` (~19% faster with zero code change).

#### Matched vs mixed-SKU `windows-desktop-main` shards (run `46211244201`)

Run `46211244201` executed all four `windows-desktop-main` shards (`--shard=1..4/4`, 405–406 modules per shard, 0 retries) for both baseline (`main`) and the PR #4741 compiled Job launcher, logging `os.cpus()[0]?.model` on every shard:

| Lane | SKU pairing | Archive/restore suites in lane | Baseline CPU | Baseline step / job | Compiled CPU | Compiled step / job | Delta (step / job) | Interpretation |
| --- | --- | --- | --- | ---: | --- | ---: | ---: | --- |
| Lane 1 | Matched (`7763` vs `7763`) | `archive-worktree-restart.test.ts` (`406` modules, `5,345` tests) | `EPYC 7763` | `650.4s` / `725s` | `EPYC 7763` | `533.1s` / `619s` | `-117.4s` (`-18.0%`) / `-106s` (`-14.6%`) | True speedup on identical hardware |
| Lane 2 | Mixed (`7763` vs `9V74`) | `worktree-archive-service.test.ts`, `worktree-archive-git.property.test.ts` | `EPYC 7763` | `640.1s` / `720s` | `EPYC 9V74` | `399.2s` / `467s` | `-240.9s` (`-37.6%`) / `-253s` | Inflated win: mixes code savings with `7763 -> 9V74` |
| Lane 3 | Mixed (`7763` vs `9V74`) | `backend-registry.test.ts`, `windows-git-job-launcher.test.ts` | `EPYC 7763` | `611.3s` / `715s` | `EPYC 9V74` | `461.4s` / `529s` | `-149.9s` (`-24.5%`) / `-186s` | Inflated win: mixes code savings with `7763 -> 9V74` |
| Lane 4 | Mixed (`9V74` vs `7763`) | `checkout-hibernation.test.ts` (`405` modules, `4,936` tests) | `EPYC 9V74` | `362.6s` / `434s` | `EPYC 7763` | `429.5s` / `511s` | `+66.9s` (`+18.5%`) / `+77s` | Sign flip (false regression) caused solely by SKU swap |

Lane 4 is the cautionary case: same-runner paired tests proved the compiled launcher eliminated `51` PowerShell/`csc`/`cvtres` launches and saved `13.0–21.3s` (`-7.3%` to `-12.2%`) on `checkout-hibernation.test.ts`, yet the unstratified cross-VM shard comparison inverted the sign to `+66.9s` (`+18.5%`) because baseline happened to land on `EPYC 9V74` and candidate landed on `EPYC 7763`.

### Same-VM cold-cache vs warm-cache ordering tax

Even on identical `AMD EPYC 9V74` runners (Windows `10.0.26100`) in run `46211244201`, whichever variant ran first on a freshly booted VM paid an ~11–21s cold-cache penalty before the second variant benefited from warmed OS page caches and binaries:

| Order | Suite | Variant | Clean wall | Operation phase | ETW `powershell` / `csc` / `cvtres` | ETW `pwragent-windows-job` | Inventory (`passed`, SHA-256 prefix) |
| --- | --- | --- | ---: | ---: | --- | ---: | --- |
| `powershell-first` | `archive-worktree-restart` | PowerShell | `224.61s` | `178.66s` | `179 / 179 / 179` | `0` | `144/144` (`92c4a9c8e8c4`) |
| `powershell-first` | `archive-worktree-restart` | Compiled | `148.21s` (`-34.0%`) | `111.53s` (`-37.6%`) | `2 / 3 / 3` (`0` in workers) | `178` | `144/144` (`92c4a9c8e8c4`) |
| `compiled-first` | `archive-worktree-restart` | PowerShell | `221.18s` | `177.64s` | `179 / 179 / 179` | `0` | `144/144` (`92c4a9c8e8c4`) |
| `compiled-first` | `archive-worktree-restart` | Compiled | `169.68s` (`-23.3%`) | `114.57s` (`-35.5%`) | `2 / 3 / 3` (`0` in workers) | `178` | `144/144` (`92c4a9c8e8c4`) |
| `powershell-first` | `checkout-hibernation` | PowerShell | `174.43s` | `190.41s` | `52 / 52 / 52` | `0` | `117/117` (`be25bfa53415`) |
| `powershell-first` | `checkout-hibernation` | Compiled | `153.10s` (`-12.2%`) | `168.29s` (`-11.6%`) | `2 / 3 / 3` (`0` in workers) | `51` | `117/117` (`be25bfa53415`) |
| `compiled-first` | `checkout-hibernation` | PowerShell | `177.49s` | `189.77s` | `52 / 52 / 52` | `0` | `117/117` (`be25bfa53415`) |
| `compiled-first` | `checkout-hibernation` | Compiled | `164.48s` (`-7.3%`) | `173.62s` (`-8.5%`) | `2 / 3 / 3` (`0` in workers) | `51` | `117/117` (`be25bfa53415`) |

Comparing the `compiled` rows across the two orders isolates the cold-VM tax:

- `archive-worktree-restart`: `169.68s` (`compiled-first`) vs `148.21s` (`powershell-first`) — a **`21.47s`** first-run penalty.
- `checkout-hibernation`: `164.48s` (`compiled-first`) vs `153.10s` (`powershell-first`) — an **`11.38s`** first-run penalty.

Running both `baseline-first` and `candidate-first` on fresh VMs brackets the true clean-wall speedup (`-23.3%` to `-34.0%` and `-7.3%` to `-12.2%`) instead of attributing cold-start warm-up to the candidate.

### Linux (`ubuntu-latest`) and macOS (`macos-26`) observations

Standard CI jobs on Linux and macOS have not historically logged CPU model strings, so the observations below reflect combined runner SKU and host-contention variance rather than isolated CPU SKU telemetry:

- **`ubuntu-latest` unit suites** ([`docs/linux-unit-sharding.md`](linux-unit-sharding.md#runner-speed-evidence-and-lane-count)): Across six runs (`44021057434`, `44102962515`, `44107691727`, `44108073103`, `44114042498`, and PR run `44111357566`), median per-file execution ratio across twelve balanced lanes ranged from **`0.69×` to `1.22×`** (a `1.77×` slow-to-fast spread on balanced workloads), pushing an otherwise healthy lane past the 10-minute step limit at `1.20×`.
- **`ubuntu-latest` Desktop E2E** ([`docs/desktop-e2e-shard-timings.md`](desktop-e2e-shard-timings.md#november-24-allocation)): On `main` run `45525513730` attempt 1, Linux lane 1 ran ~**`1.4×`** slower per test than comparable runs on the same allocation, causing a normally 6.5-minute lane to hit the 10-minute timeout.
- **`macos-26` Desktop E2E** ([`docs/macos-desktop-e2e-timings.md`](macos-desktop-e2e-timings.md#same-head-comparison)): At identical commit `26f16e99b62f16fd1eb1a879dc3b034e0ebd549` (PR #3736, run `43689945294`), lane 2 attempt 1 timed out at 15 minutes (`724.9s` across 94 comparable tests) while attempt 2 on another `macos-26` VM finished in `12:25` (`604.6s`, a distributed **`1.20×`** median per-test slowdown across 69 of 94 tests). Even with Spotlight indexing disabled (`41771113480`, `41771113530`, `41771113522`), identical four-lane runs varied from `9:09` to `13:23` on lane 3 and `7:00` to `9:52` on lane 4.

General guidance: treat single-run wall-time shifts under ~25–35% on `windows-latest`, `ubuntu-latest`, or `macos-26` as unattributed until backed by hardware metadata, paired runs, or SKU-independent work counters.

## Required measurement checklist for GHA CI performance claims

Every GHA CI speedup claim, regression attribution, or shard/workflow timing benchmark must satisfy all six requirements below:

### 1. Record runner hardware metadata in every benchmark job

Log and archive runner hardware metadata at the start of every job (before running tests) and include it in any reported table:

```sh
node --input-type=module -e '
  import os from "node:os";
  import { writeFileSync } from "node:fs";
  const info = {
    model: os.cpus()[0]?.model ?? "unknown",
    workers: os.availableParallelism(),
    release: os.release(),
    node: process.version,
  };
  console.log("Runner", JSON.stringify(info));
  writeFileSync(process.argv[1], JSON.stringify(info, null, 2));
' "$RUNNER_TEMP/runner.json"
```

### 2. Use paired same-runner toggling in both orders for targeted benchmarks

For targeted suite or code-path benchmarks, keep one VM and one installed `node_modules`, and toggle the candidate diff in place with `git apply` / `git apply -R` (removing any newly created untracked files after reversing the patch). Run a matrix of **both** orders on fresh VMs:

- `baseline-first`: run baseline, then apply candidate patch and run candidate.
- `candidate-first`: apply candidate patch and run candidate, then reverse patch and run baseline.

Keep **clean** wall-time runs separate from **instrumented** runs (profilers, ETW, Trace2) so instrumentation overhead never contaminates the clean wall-time comparison.

### 3. Track SKU-independent work counters alongside wall time

Wall time is a noisy proxy; deterministic work counters prove the mechanism regardless of which CPU SKU a runner receives. Capture the counters relevant to the path being changed:

- **OS process launches**: Windows ETW kernel process-start counts (`powershell`, `csc`, `cvtres`, `git`, native helpers) or POSIX process-spawn accounting. In PR #4741, kernel process counts proved `powershell`/`csc`/`cvtres` dropped from `179 / 179 / 179` to `2 / 3 / 3` (`0` in worker tests) while `pwragent-windows-job` rose from `0` to `178` and `git` stayed exact at `3,069`.
- **Git command volume**: `GIT_TRACE2_EVENT=<file>` start counts, command-name counts, and exit durations.
- **SQLite commits**: commit counts and write budgets via `measureSqliteWrites` / `pnpm test:sqlite-writes` (see [SQLite Write-Volume Instrumentation](../apps/desktop/docs/sqlite-write-volume.md#sqlite-write-volume-instrumentation)).
- **Exclusive phase breakdowns**: non-overlapping phase totals (`seed`, `fixture`, `setup`, `cleanup`, `operation`) so reductions in the target phase are distinguished from setup or teardown drift.

### 4. Assert test inventory parity

A faster run that silently skipped, filtered, or failed to finish tests is not a speedup. For Vitest runs, pass `--reporter=./scripts/ci/vitest-ci-reporter.mjs` with `PWRAGENT_CI_TEST_REPORT=<path>` and verify both baseline and candidate reports satisfy:

- `report.complete && report.shutdownComplete && !report.unhandledErrors`
- Identical test count and per-state breakdown (`pass`, `skip`, etc.)
- Identical SHA-256 digest of the sorted `[repoRelativeFile, name, state, mode]` array:

```js
import { createHash } from "node:crypto";
import path from "node:path";

const entries = report.suites
  .flatMap(({ file, tests }) =>
    tests.map(({ name, state, mode }) => [
      path.relative(process.cwd(), file).replaceAll("\\", "/"),
      name,
      state,
      mode,
    ]),
  )
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
```

For Playwright runs, confirm identical collected test IDs across every lane (see [`docs/desktop-e2e-shard-timings.md`](desktop-e2e-shard-timings.md)).

### 5. Stratify full-shard and active-job comparisons by CPU SKU

Full-shard runs (`--shard=K/N`, active CI workflows, multi-lane E2E) execute on separate VMs and cannot avoid cross-runner assignment. When reporting them:

- Annotate every row with its recorded CPU SKU (`os.cpus()[0]?.model`) and label each pair as **matched SKU** or **mixed SKU**.
- Never conclude a speedup or regression from a single cross-SKU pair.
- Report retry counts, failed attempts, and cancelled jobs transparently — never drop retries from wall-time totals or treat cancelled jobs as completed timing samples (see [`docs/ci-timing-audit.md`](ci-timing-audit.md#coverage-and-interpretation)).

### 6. Keep throwaway benchmark workflows on separate experiment branches

Do not merge temporary benchmark workflows, candidate `.patch` files, or profiling scripts into `main`. Run them from a dedicated branch (for example `experiment/<topic>`) triggered on push to that branch, upload compact JSON artifacts, and cite the GitHub Actions run URLs in the product PR.

Historical harness references in this repository:

- `origin/experiment/windows-archive-launcher-bench` (run `46211244201`) — paired same-runner `powershell-first` / `compiled-first` toggling, ETW + Trace2 + exclusive phase counters, SHA-256 inventory parity, and SKU-annotated 4-lane shard runs.
- `origin/experiment/ci-windows-desktop-main-cost` (run `46201714257`) — initial Windows process-cost and phase attribution harness.

## Related documents

- [Development Checks and Formatting](development-checks.md)
- [Primary CI Timing Audit](ci-timing-audit.md)
- [Linux Unit-Test Allocation](linux-unit-sharding.md)
- [Desktop E2E Shard Allocation](desktop-e2e-shard-timings.md)
- [macOS Desktop E2E Timing Study](macos-desktop-e2e-timings.md)
- [SQLite Write-Volume Instrumentation](../apps/desktop/docs/sqlite-write-volume.md#sqlite-write-volume-instrumentation)
