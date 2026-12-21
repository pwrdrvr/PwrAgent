# Federation owner capabilities and Phase 2 evidence

[PWR-948](https://linear.app/pwrdrvr/issue/PWR-948) follows [Phase 1 PR #5699](https://github.com/pwrdrvr/PwrAgent/pull/5699).
The Phase 1 merge is an ancestor of the main revision used here. The middle
column isolates changes on main between the two phases.

## Scorecard

| Measure | Phase 1 merge `37ae0eea3` | Starting main `b565dfdc1` | Phase 2 `c69eb03d1` |
| --- | ---: | ---: | ---: |
| External main files matching the runtime search | 43 | 44 | 1 |
| Literal `getDesktopFederationRuntime()` calls there | 292 | 294 | 2 |
| DesktopFederationRuntime public method bodies | 148 | 150 | 138 |
| FederationRemoteBackendClient public method bodies | 172 | 172 | 107 |
| DesktopRemoteBackend public method bodies | 20 | 20 | 20 |
| Bridge registration sites | 167 | 167 | 103 |
| Runtime registration sites | 13 | 13 | 13 |
| federation-runtime.ts lines | 12,654 | 12,739 | 12,368 |
| federation-backend-bridge.ts lines | 4,988 | 4,988 | 4,145 |
| pwf3-desktop-engine.ts lines | 2,650 | 2,650 | 2,650 |
| Main production TS/TSX lines | 617,200 | 620,385 | 619,497 |
| Of which main/federation | 59,567 | 61,109 | 60,214 |
| Registry queries / commands | 79 / 159 | 79 / 159 | 79 / 159 |

Run `node scripts/measure-federation-api.mjs [checkout]` from the repository
root. To measure an older revision, supply a directory containing a Git
archive of `apps/desktop/src/main` and `packages/shared/src/contracts/pwf3-registry.ts`.
The script prints all matching paths. It excludes test directories and
`.test.ts`, counts newlines and literal `.registerHandler(` sites, and counts
TypeScript method declarations with bodies excluding private and protected
members. The external search excludes the main federation subtree only.
It includes `shell/federation/federation-window.ts` and originally matched a
comment in `runtime-federation-lease.ts`. The lease helper had no runtime call.

Across the runtime and bridge, hand-written public bodies fell from 322 to
245 (24%). Main production code shrank by 888 lines, including 895 fewer
in federation. The callable compatibility surface is larger than the method
body count. For 65 operations the client prototype and dispatch are derived
from the same typed definition. One registration loop replaced 65 separate
sites. Another 47 registry bindings share typed delegation. Operations with
special argument, policy, stream or result handling still have explicit code.

## Consumer map

Paths below are relative to `apps/desktop/src/main`. The complete original
file list is reproducible with the starting revision above.

| Original consumers | Boundary now |
| --- | --- |
| app-server services, directory Git status, PR lookup and thread maintenance | Thread, Git and maintenance ports |
| Factory admission, reviews, authority, tools, publication and scaling | Factory owner and runtime-scoped handlers |
| Messaging runtime, owner messaging, queue and resource checkouts | Messaging, queue and checkout ports |
| Shell lifecycle, owner host, quit manager and federation window | Connect, identity, shutdown and peer-window ports |
| Shell IPC for agents, app server, applications, diagnostics, messaging, Factory, research, MCP, persona, scheduling, operator requests, star map and thread tools | Domain ports and restricted remote backend methods |
| Federation IPC for administration, Cloudflare, pairing, files, services, terminal, evacuation and handoff | Gateway, pairing, file, service, terminal, administration and handoff ports |
| Headless Outpost | Shared owner composition supplies `OutpostOwner` |

**The sole external concrete consumer is `owner-services.ts`.** It owns runtime
startup, lease and disposal. The two calls connect remote events in
`wireAppServerOwnerServices` and publishers in `wireOwnerRendererEvents`.
Forge receives a deferred getter there, which the literal call count excludes.
Inside federation, `owner-access.ts` adapts the concrete runtime to structural
ports. It resolves the current instance lazily so startup and replacement
work without allocating proxies. Dependency-cruiser and the desktop owner
wiring check fence off the runtime and engines. The latter also examines
type-only imports, re-exports and dynamic imports erased from build output.

## Adding an operation, engine or carrier

Owner policy and services are bound to the owning registry. Standalone
legacy `/`, embedded compatibility and native `/v3/fed/ws` reach the same
owner handlers. Keep shipped IDs and negotiated defaults unchanged. For a
plain request, extend the shared type and use its existing binding.
`owner-engine-selection.property.test.ts` adds a test-only
`includeSummary?: boolean` to `ResolveThreadRequest`. The owner receives
`false` through the JSON request path. An already cancelled request has
no owner effect and the viewer signal stays local.

For another engine, supply an `OwnerEngineProvider` to
`initializeDesktopFederationRuntime` at first construction in the composition
root. Resolve the target's live authenticated binding at selection time.
Return `undefined` for absence before dispatch. A refusal, thrown error or
cancellation ends that attempt. The coordinator constructs the built-in
engines. Shared operations cover history, turns, rename, the main sidebar
lens, selected detail and queue. Other sidebar requests retain compatibility
routing. The test installs a third engine at the remote backend boundary
and replaces it between requests without changing application callers.

A hosted carrier can supply the listener options and key source through
`CarrierConfig` and `prepareCarrier` in `pwf3-carrier-host.ts`, and a socket
factory at the `dialPwf3` boundary. Keep identity pinning, authentication on
reconnect, effective grants, credit, cursors and engine binding in their
existing layers. A new transport need not define another operation table.

## RFC §11 verification

The [protocol RFC](rfc/pwragent-federation-protocol-v3.md) separates migration
checks from release decisions. The focused run passed 1,905 tests in 55
files. Two final deletion checks and an opt-in navigation benchmark skipped.
Typechecking, regular and typed oxlint, property budget and boundaries passed.

| Scope | Evidence |
| --- | --- |
| §§11.1–11.2 | `pwf3-four-node.oracle`, protocol-mode and runtime tests cover mixed modes both ways, upgrading B and D first, then A with C still legacy, replacement and rollback. These fixtures use current code in different modes. Historical binaries were not exercised. |
| §§11.3–11.4 | `pwf3-graph-acceptance-gate` exercises C, G1/G2 and A/B in both preference orders, route loss, narrowed grants, replay, interrupted responses, one owner effect, detach and concurrent unrelated traffic. Directional grants, relay lifetime, gateway receipt and durable retry suites cover refusal and recovery. |
| §11.5 compatibility | Owner sidebar, selected detail, queue and rename suites compare owner results, ordering, cancellation and direct/routed delivery. Desktop vertical slice and application tests inspect native serialization. Registry, compatibility and federation vectors cover TypeScript and Python. The independent Swift verifier reported 39 and 13 application values. |
| Scope limits | The non-final Tier 2 checks ran. Full native cutover, embedded deletion, legacy retirement, wire freeze and a default change remain outside Phase 2. |

The engine-selection model first failed on the original code with seed
`-1649538860`, path `0:0:0`, reduced to a single accept. The regression and
replacement, refusal and cancellation sequence are checked in. A local
1,000-sequence sweep passed. A type-only IPC import also reproduced a gap
in the boundary guard before the fix. All eight boundary tests then passed.

The transcript coalescer and owner transcript clock tests check the 49 to
50 ms boundary. The directory tests check silence at 99 ms and changed
publication at 100 ms. A local 27-case sweep crossed 4/8/16 viewers,
16/32/64 rows and 8/16/32 repeated invalidations in a warm window. On the
diagonal it visited 16/32/64 rows, encoded once per window and sent 4/8/16
frames (336/680/1,360 bytes). There were no early or unchanged publications
and no remaining pending work.

## Performance comparison

The comparison uses starting main with Phase 1 integrated and the engine
checkpoint `ab8c9fe5c`. The final CI guard and Factory handler scoping
followed the timing run. Graph assertions passed again at `c69eb03d1`.
Run the following six times per checkout for the graph sample.

```sh
PWF3_GRAPH_METRICS=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 --silent=false \
  apps/desktop/src/main/__tests__/pwf3-graph-acceptance-gate.test.ts \
  -t 'keeps a single owner through gateway loss'
```

Each pair shows before → after. Latency and observed frame bytes are medians.
Retained bytes are maxima from the trace.

| Preferred path | Operation | ms | Frame bytes | Retained bytes |
| --- | --- | ---: | ---: | ---: |
| Direct | Cold | 20.5 → 21 | 6,491 → 6,706 | 351 → 351 |
| Direct | Reconnect | 17 → 19 | 12,242 → 12,290 | 203 → 203 |
| Direct | Long turn | 36.5 → 35.5 | 16,836 → 16,972.5 | 66,024 → 66,024 |
| Direct | PTY/file | 24 → 22 | 1,063,376.5 → 1,063,521.5 | 557,048 → 557,048 |
| Indirect | Cold | 11.5 → 11 | 8,462 → 8,308 | 383 → 383 |
| Indirect | Reconnect | 8 → 7 | 11,747.5 → 11,505 | 418 → 610 |
| Indirect | Long turn | 34 → 34 | 16,798.5 → 16,948.5 | 66,239 → 66,431 |
| Indirect | PTY/file | 20.5 → 19.5 | 1,063,491 → 1,063,222 | 557,263 → 557,455 |

Direct-first reconnect rose 2 ms. Maximum heap plus external growth went
from 45,278,810 to 45,591,707 bytes. Peak active subscriptions stayed at
eight. Both samples fit the gate limits of 3 seconds per operation, 8 MiB
retained, 128 MiB growth and 128 KiB cold/reconnect, 2 MiB long turn and
7 MiB transfer traffic. The 56 × 8 KiB repeated-text turn yielded logical
throughput of 11.99 → 12.32 MiB/s direct-first and 12.87 → 12.87 MiB/s
indirect-first. The contention case combined a 2 MiB file and 16 × 32 KiB
of PTY output. These are local fixture measurements with compressible data.

A separate warm `resolveThread` client/dispatch probe used an in-process RPC
stand-in with 1/4/16 clients and 1,000/2,000/4,000 operations. At 16 clients
the five-run medians were 0.365/0.775/1.446 ms before and 0.319/0.641/1.306 ms
after. The serialized request and options stayed at 78 bytes per operation
with one effect each. This isolates binding overhead and excludes network I/O.

## Follow-up audit of concurrent transcript reads

The app server resolves a backend per read. On the compatibility path this
gave each caller its own pending-request map, so the original single-client
test missed duplicate requests. The runtime now shares the existing bounded
map across adapters for one RPC endpoint. It retains up to 32 pending keys
and drops each result after hydration or failure. Replacing the endpoint
isolates new callers. A grant change on a continuing route clears pending
entries for that peer so later requests go through admission again.

The local probe crossed 4/8/16 distinct page requests with 4/8/16 concurrent
callers per page, resolving a new adapter per call for three refreshes.
Each cell counts owner requests before → after. Origin hydrations had
identical counts. The probe used an in-memory owner with empty replays.

| Distinct pages | 4 callers | 8 callers | 16 callers |
| --- | ---: | ---: | ---: |
| 4 | 48 → 12 | 96 → 12 | 192 → 12 |
| 8 | 96 → 24 | 192 → 24 | 384 → 24 |
| 16 | 192 → 48 | 384 → 48 | 768 → 48 |

The scheduler in `federation-history-flight.dst.property.test.ts` varied
endpoint replacement, reply order, hydration order and failures for 500
runs. Seed `-1926812511`, path `0:0` reduced to one read on the old endpoint
and two on its replacement. The regression expects two total dispatches.
A second example uses the RPC endpoint and router. A third exercises grant
withdrawal without changing routes and failed on the initial sharing fix.

This audit added 15 production lines to the Phase 2 scorecard above. Main
now has 619,512 lines, including 60,229 under federation and 12,383 in
the runtime. Method, registration and consumer counts stayed unchanged.
