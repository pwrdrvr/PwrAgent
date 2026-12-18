---
name: runtime-tripwires-and-fanout-budgets
description: >-
  Run periodic audits and expand PwrAgent's content-free runtime boundary
  tripwires (`BoundaryTripwireRegistry`) and checked-in 10x/100x quantitative
  process/fanout budgets (`process-fanout-budgets.json`). Use when auditing
  silent runtime fallbacks across Federation/IPC/URL-scheme/navigation
  boundaries, locking down Git subprocess or PR/Forge/IPC fanout storms on
  synthetic 10x/100x topologies, or running a scheduled hardening pass.
---

# Runtime Boundary Tripwires & Quantitative Process/Fanout Budgets

Read [docs/runtime-configuration.md](../../../docs/runtime-configuration.md), [apps/desktop/docs/sqlite-write-volume.md](../../../apps/desktop/docs/sqlite-write-volume.md), and [docs/property-model-oracle-testing.md](../../../docs/property-model-oracle-testing.md) before editing. Follow [docs/local-cpu-checkout.md](../../../docs/local-cpu-checkout.md) and [docs/development-checks.md](../../../docs/development-checks.md#verification) for CPU budgets and verification.

Use [pwragent-parity-audit](../pwragent-parity-audit/SKILL.md) to replace manual field allowlists and scheme checks with compile-time exhaustive policies, and [pwragent-scaling-audit](../pwragent-scaling-audit/SKILL.md) to investigate a suspected O(n²) cliff. Use **this skill** for periodic hardening rounds that turn silent runtime degradations into observable tripwires and lock in Git/Forge/IPC fanout counts in checked-in JSON budgets.

## How the tripwires work (and what they never do)

Runtime boundary tripwires live in [`packages/shared/src/boundary-tripwire.ts`](../../../packages/shared/src/boundary-tripwire.ts) (`mainBoundaryTripwire` in main, `rendererBoundaryTripwire` in [`apps/desktop/src/renderer/src/lib/boundary-tripwire.ts`](../../../apps/desktop/src/renderer/src/lib/boundary-tripwire.ts)), following the same engineering contract as [`NavigationWiggleTripwire`](../../../apps/desktop/src/renderer/src/lib/navigation-wiggle-tripwire.ts):

- **Production / packaged builds — never crash, never log-spam, never write SQLite:** Violations are recorded into a fixed 64-slot, content-free in-memory ring buffer (`window.__pwragentBoundaryTripwires.snapshot()` in the renderer; `mainBoundaryTripwire.snapshot()` in main). Zero timers, zero IPC, zero SQLite writes, zero allocations on happy paths.
- **Unpackaged dev builds — throttled single-line console warning:** In addition to the ring buffer, renderer dev builds emit a throttled (1 s per `(kind, surface, reason, detail)`) single-line `[pwragent:boundary-tripwire] ...` `console.warn` so Electron's console forwarder never prints `[object Object]`.
- **Unit, parity, and E2E tests — opt-in strict assertions:** Wrap test assertions in `await registry.withStrict(async () => { ... })` (or assert `snapshot().total === 0` at teardown) to throw `BoundaryTripwireError` immediately on any silent fallback.

## 1. Pick the highest-leverage targets for this round

If the operator did not name specific targets, inspect recent `fix` and `perf` churn first:

```sh
git log -n 150 --oneline --grep='^fix(\|^perf('
```

Prioritize two families:
1. **Silent boundary degradations (tripwires):**
   - Renderer/markdown fallbacks where materialized data exists or a custom URL scheme escapes explicit routing (`ThreadMarkdown.tsx`, `load-image-blob.ts`, `TranscriptImageTile.tsx`).
   - Cross-hop Federation drift (`federation-event-stream.ts`, `transcript-images.ts`, `federation-runtime.ts` — e.g., `missing-renderer-image-parts` on federated `imageGeneration` items, unclassified runtime `AgentEvent` keys).
   - One-way stale-read overwrites in navigation/session state (`useThreadNavigation.ts` `rawTrigger` attribution into `observeNavigationLoadedRowWiggles`, `restoredFromCache` or backward `acceptedSequence`/PR-freshness regressions).
   - Desktop E2E teardown assertions verifying `window.__pwragentBoundaryTripwires.snapshot().total === 0`.
2. **Process-spawn & fanout storms (10× / 100× checked-in budgets):**
   - Bundled Git directory-status hydration (`readBundledDirectoryHead` via mocked `gitExecutable.runGitCommand`).
   - PR metadata & broken-worktree discovery (`filterStoredDiscoveredPullRequests`, `resolveGitHubRepoForDirectory`).
   - Sidebar stack-checkout scans (`StackReadObservation`, `SidebarCheckoutLaunchBudget`).
   - Factory fleet GraphQL/PR-status batching (`readFactoryProjectsBatch`, `FactoryForgeCache`) and Factory PR-chip render fanout (`FactoryPrStatusStore` / `FactoryPrChip`).
   - Transcript title-lookup reads (`thread/read` avoidance) and Federation event broadcast fanout (`FederationAccountingStream`).

## 2. Add or expand runtime boundary tripwires

1. Add any new `BoundaryTripwireKind` or `BoundaryTripwireReason` to the closed unions in [`packages/shared/src/boundary-tripwire.ts`](../../../packages/shared/src/boundary-tripwire.ts).
2. **Keep every recorded event strictly content-free:** Never pass URLs, file paths, thread IDs, titles, prompts, or secrets. Any dynamic `detailCode` must pass `sanitizeBoundaryDetailCode` (short static identifier tokens only).
3. **Keep the happy path zero-cost:** Guard tripwire calls so they only execute inside degraded/fallback branches or via zero-allocation key checks. Never add timers, IPC, or SQLite writes.
4. **Prevent false positives:** Classify legitimate degradations (e.g., plain remote `https://` markdown images with no materialized parts, rolling-upgrade peer skew, explicit thread rewind/owner switch) before wiring. Never turn production/untrusted-peer ingress into throwing assertions.
5. **Respect packaged-build policy:** Do not add production env vars. If adding a dev-only env var (e.g., for E2E strict mode), register it in `devOnlyVars` in [`apps/desktop/src/main/shell/index.ts`](../../../apps/desktop/src/main/shell/index.ts) and document it in [`docs/runtime-configuration.md`](../../../docs/runtime-configuration.md) so packaged builds ignore and log it.
6. Prove both directions in tests: clean happy paths record `0` events, and a simulated silent degradation fires the tripwire (and throws `BoundaryTripwireError` inside `withStrict`).

## 3. Add checked-in 10× / 100× process & fanout budgets

Use [`apps/desktop/src/main/__tests__/fixtures/process-fanout-budget.ts`](../../../apps/desktop/src/main/__tests__/fixtures/process-fanout-budget.ts) and [`apps/desktop/src/main/__tests__/process-fanout-budget.test.ts`](../../../apps/desktop/src/main/__tests__/process-fanout-budget.test.ts) (mirroring `sqlite-write-budget.ts`):

1. Drive **real production classes/services** against deterministic boundary stubs (`runGit`, `gitExecutable.runGitCommand`, `fetch`, in-memory streams) — never real network calls or 100 temp repos on disk, and never wall-clock latency assertions.
2. Measure **paired synthetic topologies at `N = 10` and `N = 100`** (both cold concurrent waves and warm repeat waves).
3. Record exact deterministic integer counters with `expectProcessFanoutBudget`:
   ```ts
   expectProcessFanoutBudget({
     scenario: "my-subsystem-10x",
     note: "10 items: cold concurrent wave + warm repeat wave",
     counts: small,
   });
   ```
4. Pair every 10×/100× scenario with `expectSubquadraticScaling` so O(N²) growth fails loudly with the exact multiplier even if someone tries to blindly bump the JSON:
   ```ts
   expectSubquadraticScaling({
     name: "my-subsystem cold spawns",
     smallN: 10,
     largeN: 100,
     smallCount: small.coldSpawns,
     largeCount: large.coldSpawns,
     maxRatio: 10.5,
   });
   ```
5. Record intentional changes with `pnpm test:process-budgets --update --maxWorkers=4`, then re-run `pnpm test:process-budgets --maxWorkers=4` (without `--update`) so bidirectional exact assertions pass against [`process-fanout-budgets.json`](../../../apps/desktop/src/main/__tests__/fixtures/process-fanout-budgets.json).
6. Keep `fc.assert` strictly on pure in-memory helpers (`<= 100` runs, `< 200 ms`); use deterministic scenarios for budget suites so `pnpm lint:property-budget` adds zero violations.

## 4. Verification before committing

Run focused checks within the local CPU budget (4 CPUs):
1. `pnpm test:process-budgets --maxWorkers=4` plus focused Vitest suites for any touched tripwire tests (without `--update` / `UPDATE_PROCESS_FANOUT_BUDGETS`).
2. `pnpm test:sqlite-writes <touched main test files>` — confirm **0 added SQLite writes** (`0 MB/day`).
3. `OXLINT_THREADS=4 pnpm lint:oxlint` and `OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed --quiet` (when touching production files).
4. `GOMAXPROCS=4 pnpm typecheck`.
5. `pnpm lint:property-budget` and `pnpm lint:boundaries`.
6. `pnpm check:main-bytecode` and/or `pnpm check:renderer-bytecode` when touching reachable main or renderer production modules.

## 5. Report and follow-ups

Summarize targets added, 10× vs 100× counts and scaling ratios, tripwire false-positive analysis, and verification results. If an audit round uncovers an out-of-scope bug or storm, raise a PwrAgent to-do card with `add_todo` containing a standalone reproduction prompt.
