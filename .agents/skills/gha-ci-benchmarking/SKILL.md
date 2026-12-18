---
name: gha-ci-benchmarking
description: >-
  Design, run, and interpret GitHub Actions CI performance benchmarks without
  being misled by runner CPU SKU variation or cold-cache ordering bias. Use
  when investigating a CI slowdown or timeout, validating a CI/test/build
  speedup, or writing a PR performance claim backed by GitHub Actions runs.
---

# GitHub Actions CI Benchmarking

Read [the GHA CI benchmarking reference](../../../docs/gha-ci-benchmarking.md) for the observed runner-variance tables (`windows-latest` `EPYC 7763` vs `EPYC 9V74`, ~11–21s cold-VM ordering tax, and Linux/macOS variance) and full policy.

## 1. Triage before chasing a regression or celebrating a win

Before attributing a GitHub Actions duration change to a commit:

- **Check whether CPU SKU is known.** GitHub Actions' default setup banner logs OS, region, and image version, **not** CPU model. On `windows-latest`, landing on `AMD EPYC 7763` vs `AMD EPYC 9V74` swings CPU/process-heavy Vitest + Git jobs by ~20–35% and can flip the sign of a real improvement (for example, PR #4741 run `46211244201` Lane 4 showed `+66.9s` / `+18.5%` solely from a `9V74` vs `7763` mismatch).
- **Check retries and cancellation.** Verify whether the slower job ran an internal retry, a CI selective-retry step, or hit a job deadline. Never compare a cancelled/partial run as a completed sample.
- **Check work counters first.** If deterministic counters (process launches, `GIT_TRACE2_EVENT` command counts, SQLite commits, test count/inventory) did not change, treat a single-run wall-time shift under ~25–35% as unattributed runner noise until proven otherwise.

## 2. Build the harness on a separate experiment branch

Keep throwaway benchmark workflows, candidate `.patch` files, and profiling scripts off `main` and off the product PR branch:

1. Create a dedicated branch such as `experiment/<topic>` based on the comparison baseline (typically `origin/main`).
2. Generate the exact diff under test into the experiment directory (for example `git diff <base>..<candidate> > .github/experiments/<topic>/candidate.patch`) so the same runner can toggle between baseline and candidate without changing `node_modules`.
3. Trigger the benchmark workflow only on `push` to `experiment/<topic>` (or `workflow_dispatch`). See historical harnesses on `origin/experiment/windows-archive-launcher-bench` (run `46211244201`) and `origin/experiment/ci-windows-desktop-main-cost` (run `46201714257`) for working layouts.

## 3. Run paired same-runner A/B in both orders

For targeted suite or code-path benchmarks, run a matrix over **both** execution orders (`order: [baseline-first, candidate-first]`) on fresh VMs:

1. **Log hardware metadata first** in every job and upload it as JSON:

   ```sh
   node --input-type=module -e '
     import os from "node:os";
     import { writeFileSync } from "node:fs";
     const info = {
       order: process.env.ORDER ?? "single",
       model: os.cpus()[0]?.model ?? "unknown",
       workers: os.availableParallelism(),
       release: os.release(),
       node: process.version,
     };
     console.log("Runner", JSON.stringify(info));
     writeFileSync(process.argv[1], JSON.stringify(info, null, 2));
   ' "$out_root/runner.json"
   ```

2. **Share one VM and one `node_modules` across the pair.** Install dependencies once, then toggle the candidate diff in place:
   - Apply candidate: `git apply "$scripts/candidate.patch"`
   - Reverse candidate: `git apply -R "$scripts/candidate.patch"` and verify `git status --porcelain` is clean (remove any newly created files if needed, and reset any instrumented test files with `git checkout -- <file>`).
3. **Separate clean wall time from instrumented runs.** Run each variant once cleanly (default reporter + `--reporter=./scripts/ci/vitest-ci-reporter.mjs` with `PWRAGENT_CI_TEST_REPORT=<dir>/clean.json`) to measure unperturbed wall time, then run the instrumented pass (`profile.json`) to collect work counters.
4. **Collect SKU-independent work counters** matching the hypothesis:
   - Windows kernel process starts (ETW) or POSIX spawn counts.
   - Git command counts and timings via `GIT_TRACE2_EVENT=<dir>/git.trace`.
   - SQLite commit counts via `measureSqliteWrites` / `pnpm test:sqlite-writes`.
   - Non-overlapping exclusive phase totals (`seed`, `fixture`, `setup`, `cleanup`, `operation`).
5. **Fail the job on inventory drift.** Parse `clean.json` and `profile.json` and assert:
   - `report.complete && report.shutdownComplete && !report.unhandledErrors`
   - Identical count, state breakdown, and SHA-256 digest of sorted `[repoRelativeFile, name, state, mode]` tuples between clean vs instrumented and between baseline vs candidate.

## 4. Stratify full-shard and active-job runs by CPU SKU

When measuring full CI shards (`--shard=K/N`, active workflow jobs, or multi-lane E2E) where baseline and candidate execute on different VMs:

- Log `os.cpus()[0]?.model`, `os.availableParallelism()`, `os.release()`, and `process.version` in every lane before the test step.
- Annotate every row in the comparison table with Baseline CPU, Candidate CPU, and whether the pair is **matched SKU** or **mixed SKU**.
- Never conclude a speedup or regression from a single cross-SKU pair. Treat mixed-SKU rows as annotated context, and base wall-time conclusions on matched-SKU pairs plus same-runner A/B and work-counter evidence.
- Report retry counts and any failed/cancelled attempts verbatim; keep retry durations in totals and exclude cancelled jobs from completed timing claims.

## 5. Report evidence cleanly

Include in the product PR (or timing doc):

1. GitHub Actions run URL(s) and exact base/candidate commits.
2. Runner hardware metadata (`model`, `workers`, `release`, `node`).
3. Both execution orders (`baseline-first` and `candidate-first`) for same-runner A/B tables, showing clean wall time alongside SKU-independent work counters and the verified test count + SHA-256 inventory digest.
4. SKU-stratified full-shard results (if run), explicitly distinguishing matched-SKU lanes from mixed-SKU lanes.
5. Confirmation that throwaway benchmark workflows remain on the `experiment/...` branch and are not merged into `main`.

## Gotchas

- **Cold-VM first-run tax:** On fresh `windows-latest` runners (`EPYC 9V74`), the first suite run paid `11–21s` more than the second run on the same VM. A single `baseline-first` run always flatters the candidate; always run both orders.
- **Windows paths in Git Bash:** Pass Windows-formatted paths (`cygpath -am "$dir"`) to `PWRAGENT_CI_TEST_REPORT`, `GIT_TRACE2_EVENT`, and `NODE_OPTIONS=--require=...` on `windows-latest`.
- **Dirty tree after `git apply -R`:** Always check `git status --porcelain` between variants so leftover build outputs, newly created files, or temporary instrumentation do not leak into the second run.
- **Playwright shard verification:** For E2E changes, verify exact collected test-ID parity across all lanes (`playwright test --list --shard=K/N --reporter=json`), not just total test count.
