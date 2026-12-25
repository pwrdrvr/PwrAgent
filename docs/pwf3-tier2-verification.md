# Native federation Tier 2 verification

This is a contributor reproduction record for the M5 Max checkout on 2026-12-23. It does not authorize a wire freeze, a change to protocol selection or retirement of the standalone listener. [The owner evidence map](pwf3-tier2-owner-evidence.md) lists what each operation family has and has not proven.

## Owner parity review on v1.6.37

The starting point for these checks was `336f6d79298aab7264dd8c82300c6506d2483b7e` on `pwf3/native-tier2-connect8-m5`. This pass keeps the published operations and adds five queries and four commands under THREADS_CORE v5. The dispatcher now binds 86 queries and 165 commands. The extra subscription carries owner change notifications. The existing command subscription has an appended set of receipt variants. Compatibility tests pin the original and extended descriptors separately.

- The first direct and gateway examples and pending-turn completion case produced nine failures before the fixes. Two further feed and project examples failed because the collection path treated a selector as a backend and thread pair. The 401-card example now checks complete results across three pages from one owner read.
- The SQLite example uses the production viewer, native sessions, dispatcher, local operations and isolated to-do and review services. Both routes still failed a valid deferral after the initial transport fix. The review service requires the same-thread card as a separate argument. The example checks an unrelated card first and then inspects the persisted finding and the normalized viewer response.
- Other native cases use controlled downstream results for research, queue admission, notification buckets, CI deployment and viewer-start operations. They exercise serialization and the actual desktop adapters. They do not submit real jobs, call a live provider, stop an application or modify an operator profile.
- The owner watch tests use serialized change streams and verify cancellation, grant loss and shutdown countdowns. A separate callback ordering test exercises transcript reinstallation across session replacement. These tests do not measure renderer repaint time or certify a historical binary. The latency caveat below still applies.

Run the checks in the following section with the additional Vitest filters `federation-thread-todos thread-todo-operations-owners thread-review-runtime federation-operator-questions federation-research federated-agent-notifications`. The focused CI step includes `pwf3-tier2-owner-work`.

## Rebase and audit against v1.6.37

On 2026-12-23 the fetched `origin/main` and release tag `v1.6.37` both resolved to `fa2f808ec77c1dfbe9b84c62efd2613787c636b8`. That base still had the embedded envelope link. The 41 signed commits rebased onto it end at `9fa29afa9e1965abd310f5c953eccea4b1e72f94`. The tested fixes are in `1e8b20da2ca7328702db3466fbe98b17517ddb76` on `pwf3/native-tier2-connect8-m5`.

- After the rebase, the direct terminal test timed out and the four-node oracle lost progress before exit. The owner published the exit but the desktop never subscribed. The viewer now observes the initial state and live changes for the current lease. Both cases passed with 300 KiB and 900,000 bytes respectively before exit. A separate assertion caught native output passing through the local legacy notification handler. Native output now goes directly to the desktop event listener.
- The service-watch model schedules owner listing, scan and stop replies while viewers join or leave. A stop in one window left another window showing a stale process. The first failure shrank to two viewers with seed `725438504`, path `0:0:0`. The named case checks both windows. The initial and final scaling probes used one owner, one thread, 8/16/32 simultaneous windows and 1/2/4 polls per window. Native scan requests went from 8/16/32 to 1/1/1 for every poll count. These count requests to the owner, which can itself coalesce OS scans.
- Rolling time back 60 seconds kept both caches stale and prolonged the stop wait for a process that ignored the signal. Named tests use an injected clock and fake timers. Both caches refresh across rollback and elapsed time now bounds the wait.

The selected suite passed 2,002 tests in 114 files. The service-watch property also passed 500 schedules. Reproduce in an isolated frozen install under a four-CPU checkout.

```sh
export PWRAGENT_CPU_BUDGET=4 GOMAXPROCS=4
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3 federation-services-ipc.property federation-services.test.ts federation-services-v2 federation-pty-service thread-servers.test.ts connect-links.test.ts connect-link-page.property shared-relay.test.ts desktop-config-roundtrip-audit pty-reattach pty-stream-recovery pty-open-route-replacement pty-resize-input-ordering dormer-link.test.ts federation-runtime.test.ts federation-shutdown.test.ts
MBT_RUNS=500 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3-service-watch.dst.property.test.ts
OXLINT_THREADS=4 pnpm lint:oxlint
OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed
GOMAXPROCS=4 pnpm typecheck
pnpm lint:property-budget
pnpm lint:boundaries
pnpm check:main-bytecode
```

Typecheck, both oxlint passes, boundaries (9,268 modules and 39,999 dependencies), property budget and main bytecode passed. Syntax lint emitted warnings. The bytecode checker reported 558 unmapped functions and maxima of 25,476 / 24,810 / 24,499 bytes for Vitest / Node / Electron against 25,600.

The timing tables below belong to the earlier base. The observed PTY/file latency increase remains an open measurement limitation. This audit used isolated owner and process fixtures. It did not repeat the matched timings or exercise a live desktop.

## Historical CONNECT v8 integration on the pinned base

- The pre-rebase tip `d38ca3fcc6ec31d8a801434690be1f0733c531eb` is retained on `pwf3/native-tier2-pre-rebase-16-37`. That branch starts at `c141db13c2d6c781f933e4887dbe830f5d9bae1c` (#5771). The 39 signed cherry-picks end at `aa07b8a5883603f1a2d183dde5994d844ee525e2`. The service checkpoint is `d7fe2b9bd0c5118261ca46d2fc06c418f1c5b7ea`. The 40 signed changes through the service checkpoint plus one report commit give 41 signed commits above the pinned base. The original branch `pwf3/native-tier2-m5` remains at `39a1fd2ed2f8e33afdb86d67331c2ee72e6d2fcf`. Its recovery and historical measurements appear below.
- On the pinned base the desktop enabled 44/79 queries and 50/159 commands, counting `todo.review` as query-only. Production bindings now match all 81/81 queries and 161/161 commands. No original key disappeared. The additional keys are `tcp.servers` and `tcp.stopServer`. The 187 backend dispositions are unchanged. Discovery and stop require TCP profile 3, THREADS_CORE 5, scope 128, service forwarding, visibility and the owner's forwarding policy. The receiver rechecks authorization after process proof. Discovery returns at most 64 rows. CONNECT profile 8 retains phone-only open, pull, push and close. Desktop peers use CONNECT 7. Protocol selection remains opt-in, with standalone legacy at `/` and native at `/v3/fed/ws`.
- Run the two commands below in place of the broad and CI Vitest commands in **Reproduction**. Run all other commands there unchanged. Verify signatures with `git log --format='%G? %H' c141db13c2..HEAD` and the base relationship with `git merge-base --is-ancestor c141db13c2 HEAD`.

```sh
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3 owner-sidebar owner-queue owner-selected-detail owner-thread-rename owner-engine-selection federation-history-flight federation-router.test.ts federated-launchpad-model-defaults desktop-config-roundtrip-audit outpost-model-sync outpost-self-update messaging-access-control checkout-peer-catalog.property thread-turn-queue-guard factory-federation-peer federation-shutdown federation-service federation-runtime.test.ts thread-links.test.tsx forge-agent-tools forge-tool-bridge connect-links.test.ts connect-link-page.property connect-service.test.ts connect-service.dst connect-actions.dst connect-reads.oracle connect-threads.oracle connect-v5-create connect-dashboard connect-computers connect-inventory connect-registration thread-servers.test.ts
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3-tier2-no-legacy-gate pwf3-tier2-complete-cutover pwf3-tier2-dispatch pwf3-tier2-checkouts pwf3-tier2-queue pwf3-tier2-factory pwf3-tier2-schedules pwf3-tier2-controls pwf3-tier2-forge connect-links.test.ts pwf3-resource-rpc.test.ts pwf3-desktop-engine.test.ts federation-shutdown.test.ts pwf3-graph-acceptance-gate pwf3-desktop-event-publisher.test.ts pwf3-compatibility pwf3-registry.test.ts
```

### Service regressions

In `connect-links.test.ts`, the pre-fix native runtime ran 12 viewer scans for 12 remote watches. A missing native client could reach the legacy endpoint. A lost ingress or revoked capability could leave a page accepting pushes. An authorization change during owner proof still allowed a declaration. Removing a service used port 1. Each failed in both route configurations. After the scan fix, a 30-watch burst still made 30 service-list requests. The test now requires one server query and one service-list query from the final hop and exactly one process scan. Leaving cancels the wait. Neither caller can use an unavailable native connection to select a legacy RPC endpoint.

The fixtures drive the production desktop service actions and phone reader through serialized sessions with direct or relayed owner legs. A real loopback HTTP response goes through the leased forward. The test inspects decoded Lane 2 methods and Lane 4 TCP data, checks holder cleanup and repeats the same stop ID after reconnect without signaling a replacement process. ThreadServers uses a controlled process table and signal function. The phone listener stands in for Swift. TCP v2 with an older thread profile initially failed to open a previously advertised localhost port. A profile refusal now permits that thread-scoped lookup only for localhost. A portable listing cannot prove an explicit address family. Missing proof, policy denial and unsupported stops remain failures.

### Results at the service checkpoint

The broad filter passed 2,463 tests in 142 files. The 61 opt-in service tunnel measurements were skipped. The unconditional CI selection passed 440 in 17 files, including the graph, decoded frames, single directory publication, ordered raw resources and the 50/100 ms virtual deadlines under continuous input. The DST selection passed 15 with MBT_RUNS=500. These runs overlap. The additional selection below passed 425 in 10 files.

```sh
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 scripts/connect-ios.test.mjs scripts/connect-viewer.test.mjs federation-pty-service.test.ts host-spawn-env.test.ts integrated-terminal-service.test.ts ThreadServices.test.tsx connect-pairing.test.ts connect-readiness.test.ts connect-repair-ipc.test.ts connect-repair.test.ts
```

Both directions against v1.6.32 and v1.6.33 source codecs covered 79 reads, 159 dispatches and 159 receipts per direction per version with generated values. Historical profile negotiations in the session fixtures are synthetic. There was no historical executable, installed application, physical phone, Simulator or live host process test. Swift and Python each passed 39 positive and 13 negative vectors. Typecheck, both oxlint passes, boundaries (9,222 modules and 39,796 dependencies) and property budget (4,565 files and 1,033 baselined violations) passed. Bytecode maxima were 25,572 / 24,810 / 24,586 bytes for Vitest / Node / Electron, below 25,600. The checker reported 558 unmapped functions and a direct eval warning in discord.js.

### Matched graph results for c141db13c2 → d7fe2b9bd0

Use **Matched graph runs** below with `mkdir .local/c141`, `git archive c141db13c2 | tar -x -C .local/c141` and `pnpm install --offline --frozen-lockfile` in the archive. Run the gateway-loss filter before applying the test-only patch there, then compare the steady G1 filter ending in `false`. Eight alternating pairs per filter used the final code. Both gateway-loss scenarios reconnect over G1 before the long turn. Each row shows medians except the three maxima for subscription count, queue bytes and sampled heap plus external growth. The last column uses paired elapsed differences in ms.

| Scenario | Wire B | ms | MiB/s | Active | Queue B | Heap + external MiB | Paired Δ |
|---|---:|---:|---:|---:|---:|---:|---:|
| G1 first cold | 6,491.0 → 6,928.5 | 21 → 24.5 | 0.29 → 0.27 | 6 → 6 | 351 → 351 | 8.79 → 8.23 | +3.5 |
| G1 first reconnect | 12,378.0 → 12,378.0 | 17 → 12 | 0.7 → 0.97 | 6 → 6 | 183 → 183 | 1.54 → 6.07 | -4 |
| G1 first long turn | 16,640.0 → 16,499.5 | 27 → 28 | 0.58 → 0.57 | 6 → 6 | 66024 → 66024 | 30.75 → 23.44 | +1 |
| G1 first PTY/file | 1,063,351.5 → 1,064,122.0 | 21.5 → 26 | 47.19 → 39.03 | 6 → 6 | 557048 → 557048 | 43.27 → 43.04 | +3.5 |
| G2 first cold | 8,280.5 → 8,462.0 | 12 → 13 | 0.66 → 0.62 | 8 → 8 | 383 → 383 | 7.76 → 7.77 | +1 |
| G2 first reconnect | 11,593.0 → 11,593.0 | 8 → 8 | 1.38 → 1.38 | 6 → 6 | 590 → 590 | 4.61 → 5.71 | +0 |
| G2 first long turn | 16,382.0 → 16,510.0 | 25 → 25 | 0.62 → 0.63 | 6 → 6 | 66431 → 66431 | 29.91 → 29.97 | -0.5 |
| G2 first PTY/file | 1,063,440.0 → 1,063,151.5 | 18 → 18 | 56.34 → 56.33 | 6 → 6 | 557455 → 557455 | 42.27 → 42.37 | +0 |
| Fixed G1-A long turn | 16,958.0 → 16,497.5 | 40 → 34 | 0.4 → 0.47 | 6 → 6 | 66024 → 66024 | 8.31 → 4.56 | -7 |
| Fixed G1-A PTY/file | 1,063,725.0 → 1,064,062.0 | 27 → 29.5 | 37.57 → 34.41 | 6 → 6 | 557048 → 557048 | 44.12 → 43.86 | +4 |

The initial 28 → 35 ms long-turn increase did not recur at that magnitude. PTY/file remains a latency risk. In the G1-first sequence the paired PTY/file differences ranged from −6 to +21 ms, with a +3.5 ms median. On steady G1, six of eight pairs were slower, one was unchanged and one was faster, with a +4 ms median. G2-first PTY/file was flat after reconnect. Peak queue bytes and subscription counts matched in every row. Wire medians for those transfers moved by less than 0.1%. The graph exercises PTY and resources without calling the desktop server-discovery UI. The earlier GC observations below are useful context but cannot attribute this change to GC or a particular patch. These shared-host measurements do not establish latency parity.

## Historical source and coverage through 39a1fd2ed2

- Baseline `0cfec987d181b4d1c252405f4d24ab64e115a86e`. Comparison base `c12f12087eeb35d6f7d3d52d2cded3459ec59d2f`.
- The 35 signed commits through `20ee7810ba5d73ad340916b6f52a44afdb1dc1f2` remain intact. Recovery `6e519214fd06a541ed574a15a6a1ef0ee4ba1f63` has that parent and tree `5fbb52ed59cbc6a3d513a0bf66f84069e80d3d90`, identical to the saved snapshot `922bd211cc9ff1bb4005bd3fbf25717e32a7c36e`. The unsigned snapshot is outside the implementation ancestry.
- Resource fix `d96655f8f1ea09a1550ba3491689f3224b5af165`. Tested code `210a72480e5e7bbf194ec8d81639b3bd14f4e57d`, 38 verified signed commits above the comparison base. Check with `git log --format='%G? %H' c12f12087e..210a72480e`.
- Compare keys in `buildQueries` and `buildCommands` in the shared PWF3 registry with the baseline desktop engine's enabled set (count `todo.review` only as a query), then with `queryBindings` and `commandBindings` in the desktop domain adapter. Queries went from 44/79 to 80/80 including `queue.lookup`. Commands went from 50/159 to 160/160 including `tcp.declareLink`. No original keys disappeared. The 187 backend names include 183 in RFC §8.9 and four later names. Four retired methods are expressly classified.
- `pwf3-tier2-dispatch.test.ts` exercises encoded requests, results, duplicate IDs, disconnected and revoked sessions, replacement ingress and stored receipts with recording ports. Its profile offers simulate both directions. It establishes protocol coverage. It cannot certify every production owner effect or optional field combination.

## Regression evidence

Overlay just the recovered tests on an independent archive of the signed parent, with its own frozen install. The focused counterexamples produced 17 failures across six files. These covered direct peer roles and a late reply after reconnect, Outpost drain and admin policy, owner search ranking, merge freshness and holds, dependency evidence, attachment bounds, FIFO receipts and scheduled review capture.

The direct and routed forge result cases failed against the parent. They now compare all eight operations with the results of the owner ForgeReadService and ForgeCiClient using fixture HTTP responses and an isolated artifact directory. They check raw ZIP bytes, revocation, disabled providers, cancellation, stale ingress and older-profile refusal. The four-node oracle caught explicit undefined directory fields in search candidates. Both direct and routed reductions failed before projection cleanup.

The fixed G2 path failed at resource prepare on the base and before the route fix. A second test showed a late prepare succeeding after route withdrawal while the socket stayed open. The direct session fixture now advertises the connected peer through the router and can withdraw that advertisement. All 19 resource RPC cases pass. The two gateway-loss cases restore the short path before their load phases. The fixed-path cases separately assert 56 ordered events, exact raw 2 MiB upload bytes at every hop, Git completion before the final chunk, transcript and PTY progress during the upload, and cleanup.

The CI step **Enforce native PWF3 cutover and wire compatibility** runs unconditionally within its job. The deletion test scans production PWF3 sources and generated operations, checks the runtime directory publication path and decodes direct and routed frames. No final-delete environment variable is required. Under virtual time, 1 ms transcript updates flush every 50 ms for 1 s and 10 ms directory changes publish every 100 ms for 500 ms. The role exchange budget covers six SQLite commits and 49,472 observed WAL bytes per declaration plus assignment with receipts. At 24 exchanges/day this would be about 1.19 MB/day. It is not a periodic task.

## Reproduction

Use the repository CPU reservation process, a separate frozen pnpm install in each tree and the two pinned release tags. These commands used four CPUs on macOS. The release script archives only selected source paths and checks bundle inputs for isolation. It exchanges 79 query, 159 command and 159 receipt request/response samples per direction per version and compares command hashes. This exercises the actual v1.6.32 and v1.6.33 codecs with generated minimal values. It does not run historical binaries, full historical hosts or live providers.

```sh
export PWRAGENT_CPU_BUDGET=4 GOMAXPROCS=4
pnpm install --frozen-lockfile
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3 owner-sidebar owner-queue owner-selected-detail owner-thread-rename owner-engine-selection federation-history-flight federation-router.test.ts federated-launchpad-model-defaults desktop-config-roundtrip-audit outpost-model-sync outpost-self-update messaging-access-control checkout-peer-catalog.property thread-turn-queue-guard factory-federation-peer federation-shutdown federation-service federation-runtime.test.ts thread-links.test.tsx forge-agent-tools forge-tool-bridge
pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3-tier2-no-legacy-gate pwf3-tier2-complete-cutover pwf3-tier2-dispatch pwf3-tier2-checkouts pwf3-tier2-queue pwf3-tier2-factory pwf3-tier2-schedules pwf3-tier2-controls pwf3-tier2-forge pwf3-resource-rpc.test.ts pwf3-desktop-engine.test.ts federation-shutdown.test.ts pwf3-graph-acceptance-gate pwf3-desktop-event-publisher.test.ts pwf3-compatibility pwf3-registry.test.ts
node scripts/verify-pwf3-releases.mjs
MBT_RUNS=500 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3-desktop-event-publisher.dst.property pwf3-quic-upgrade.dst.property pwf3-directory.dst.property
swift packages/federation/test-vectors/verify-pwf3-application.swift
GOMAXPROCS=4 pnpm typecheck
OXLINT_THREADS=4 pnpm lint:oxlint
OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed
pnpm lint:boundaries
pnpm lint:property-budget
pnpm check:main-bytecode
python3 packages/federation/test-vectors/verify_pwf3_application.py
```

The broad run passed 2,196 cases in 127 files. The 61 measurement-only service tunnel cases were skipped. The CI selection passed 392 tests in 16 files. The three DST files passed 15 tests with MBT_RUNS=500. These selections overlap. Swift and Python each verified 39 positive and 13 negative application vectors. Typecheck, both oxlint passes, boundaries (9,215 modules, 39,741 dependencies), property budget (4,560 files, 1,033 baselined violations) and bytecode passed. The bytecode maxima for Vitest, production Node and production Electron were 25,572, 24,810 and 24,583 bytes against a 25,600-byte limit. The checker reported 558 unmapped functions.

The four-node oracle uses isolated owner processes. It covers migration, concurrent traffic, process replacement, rollback and reconnect. The grant and role tests use pinned test peers. Scheduled actions use an isolated store. Forge merge, provider responses and Outpost termination use controlled seams. No live deployment, installed-app restart, real shutdown, external telemetry, provider access or Cloudflare run was needed.

## Matched graph runs

From the repository root archive the comparison base into a fresh ignored directory and install with `pnpm install --offline --frozen-lockfile` there. For the new fixed-path cases only, apply the graph test delta to the archive. Keep the base implementation and its own status-response assertion. Run each filter eight times, alternating which tree starts each pair. Use the same machine and four-CPU limit. The optional metrics print one JSON object per phase.

```sh
git diff 6e519214fd d96655f8f1 -- apps/desktop/src/main/__tests__/pwf3-graph-acceptance-gate.test.ts > .local/path-cases.diff
# In the archived base, apply the test-only patch with patch -p1 using its absolute path.
PWF3_GRAPH_METRICS=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 --silent=false apps/desktop/src/main/__tests__/pwf3-graph-acceptance-gate.test.ts -t 'keeps a single owner through gateway loss'
PWF3_GRAPH_METRICS=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 --silent=false apps/desktop/src/main/__tests__/pwf3-graph-acceptance-gate.test.ts -t 'keeps foreground traffic moving.*false'
PWF3_GRAPH_METRICS=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 --silent=false apps/desktop/src/main/__tests__/pwf3-graph-acceptance-gate.test.ts -t 'keeps foreground traffic moving.*true'
```

Each arrow goes from comparison base to tested code. Bytes, elapsed time and wire MiB/s are medians. The last column is the median of paired differences in milliseconds. The other three columns show maxima for active subscriptions, retained queue bytes and sampled heap plus external growth. Rates use each run's compressed wire bytes divided by its elapsed time. Background owner traffic is included. These measurements are local graph tests on a shared host. The direct preference is C–G1–A. The longer preference is C–G1–G2–A. Both gateway-loss cases reconnect on C–G1–A.

| Scenario | Wire B | ms | MiB/s | Active | Queue B | Heap + external MiB | Paired Δ |
|---|---:|---:|---:|---:|---:|---:|---:|
| G1 first cold | 6,399.0 → 6,467.0 | 19.5 → 20 | 0.32 → 0.31 | 6 → 6 | 351 → 351 | 8.81 → 8.08 | +0.5 |
| G1 first reconnect | 12,378.0 → 11,906.0 | 14 → 10 | 0.85 → 1.14 | 6 → 6 | 183 → 183 | 2.14 → 5.97 | -4 |
| G1 first long turn | 16,760.5 → 16,570.5 | 25 → 26.5 | 0.64 → 0.6 | 6 → 6 | 66024 → 66024 | 31.02 → 30.32 | +1.5 |
| G1 first PTY/file | 1,062,913.0 → 1,063,472.5 | 19 → 22 | 53.37 → 46.12 | 6 → 6 | 557048 → 557048 | 42.98 → 42.94 | +3 |
| G2 first cold | 7,677.0 → 7,677.0 | 9.5 → 9.5 | 0.78 → 0.76 | 8 → 8 | 553 → 351 | 7.78 → 7.79 | +0 |
| G2 first reconnect | 11,641.0 → 11,641.0 | 7 → 7 | 1.59 → 1.59 | 6 → 6 | 590 → 590 | 5.03 → 5.16 | +0 |
| G2 first long turn | 16,352.0 → 16,521.0 | 22.5 → 21.5 | 0.7 → 0.73 | 6 → 6 | 66431 → 66431 | 29.97 → 29.94 | -0.5 |
| G2 first PTY/file | 1,063,290.5 → 1,063,146.0 | 15 → 15 | 67.6 → 67.57 | 6 → 6 | 557455 → 557455 | 42.4 → 42.55 | +0.5 |
| Fixed G1-A long turn | 17,029.0 → 16,473.0 | 34 → 29 | 0.48 → 0.54 | 6 → 6 | 66024 → 66024 | 8.3 → 31.6 | -5 |
| Fixed G1-A PTY/file | 1,063,420.5 → 1,064,157.5 | 22 → 26.5 | 46.09 → 38.31 | 6 → 6 | 557048 → 557048 | 43.62 → 44.11 | +3.5 |
| Fixed G1-G2-A long turn | n/a → 24767.5 | n/a → 38.5 | n/a → 0.61 | n/a → 8 | n/a → 66024 | n/a → 46.91 | n/a |
| Fixed G1-G2-A PTY/file | n/a → 1595433.5 | n/a → 33.5 | n/a → 45.43 | n/a → 8 | n/a → 622801 | n/a → 60.71 | n/a |

The base failed at resource prepare on the fixed G2 path. Both fixed G2 rows therefore show candidate-only values from eight complete runs. The initial 28 → 35 ms long turn and 23 → 26 ms PTY/file observations prompted this repeat. With the original gateway-loss sequence, the final eight pairs showed a +1.5 ms median paired long-turn delta and +3 ms PTY/file delta. With a steady short path in fresh processes, the long turn improved by 5 ms while PTY/file was slower by 3.5 ms. Neither subscription counts nor retained queue maxima increased on that path.

A separate diagnostic copied the harness and intersected Node PerformanceObserver GC intervals with each measured phase in six alternating pairs. On the steady short path, median PTY/file wall time went from 27 to 29.5 ms and median intersecting GC time from 0 to 2.92 ms. For the long turn the respective medians were 39.5 → 31 ms and 4.80 → 1.89 ms. In the first gateway-loss scenario PTY/file wall time went from 19 to 24.5 ms and GC from 0 to 2.04 ms. In six more diagnostic pairs with NODE_OPTIONS=--max-semi-space-size=64 on both sides, the first PTY/file medians were 19.5 → 21.5 ms and 0 → 1.01 ms of GC. The standard runs above used the normal runtime settings. Collection timing contributes to the variance. It does not explain every delta. A residual shared-host PTY/file latency risk remains. The wire, memory, ordering and foreground progress gates passed without adjusting any limit.
