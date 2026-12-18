# Evaluation Report: Quint / TLA+ Trace Validation vs. Single-Process Deterministic Simulation Testing (DST)

**Date:** 2026-12-07  
**Scope:** Evaluation spike + working proof-of-concept against real PwrAgent state machines (`main` at `a868e95d6`). No production code or workspace dependencies were modified.

---

## 1. Executive Summary & Verdict

An audit of 500 merged PRs (`#4676`–`#5193`, 264 runtime product fixes) found that **state-machine/lifecycle bugs (61, 23.1%)** and **async race/ordering/stale-read bugs (27, 10.2%)** represent **88 of 264 product bugs (33.3%)**. Despite 70.1% of recent fixes adding `.property.test.*` files, bugs kept recurring in the same four engines (for example, `#5064` and `#5096` hit Codex ingress status sequencing one day apart).

**Root cause discovered during this spike:** PwrAgent's existing property tests are mostly **reactive and scenario-flagged** (encoding hand-crafted toggles for bugs already diagnosed, such as `delayIdleStatusUntilTurn2Started` in `codex-consecutive-turn-readiness.property.test.ts`), rather than **proactive system-level simulators** that wrap every async boundary and network hop under a deterministic scheduler with universal invariants.

### Bottom-Line Recommendation

| Approach | Recommendation for PwrAgent | Where It Earns Its Keep |
| --- | --- | --- |
| **Proactive Single-Process DST** (`fast-check` + `fc.scheduler` + seeded virtual clocks + fault-injecting in-memory transports) | **Adopt immediately across all 4 high-churn engines (Highest ROI)** | Directly tests real TypeScript code, catches both state-machine logic bugs and async `await`-boundary glue races (`#5064`, `#5096`, `#5063`, `#5040`, `#5053`), runs in **28–185 ms** inside existing Vitest CI, zero new dependencies, zero spec-vs-code drift. |
| **Quint + Apalache / Rust Simulator** | **Adopt selectively at design time only** (for new/redesigned distributed protocols) | Shines when designing multi-actor wire protocols *before* writing code (e.g., Federation epoch/cursor proofs, multi-hop relay recovery, future distributed leases) where symbolic SMT checking (`quint verify`) exhaustively finds 9+ step corner cases that short random runs miss. |
| **Quint Trace Validation** (Vitest JSON trace → `quint test`) | **Do not adopt as a standing PR gate** (keep optional for frozen wire protocols) | Works technically and **did organically catch real spec-vs-code drift on Step 3 of our PoC**, but requires maintaining bespoke UUID-to-integer abstraction glue and still relies on a DST/MBT harness to generate interesting fault traces. For rapidly evolving TypeScript engines, maintaining both a Quint spec and a trace-projection bridge doubles maintenance cost for less bug coverage than DST alone. |
| **Lean 4 / Coq (Rocq)** | **Rule out** | Proof-maintenance overhead is orders of magnitude too high for weekly-evolving Electron/Node TypeScript engines, has no practical extraction to PwrAgent's TypeScript runtime, and Coq/Rocq carries LGPL-2.1-only licensing. |

---

## 2. Selected Target State Machines

We picked two complementary engines from the highest-churn list to expose where formal modeling vs. single-process DST each win and lose:

1. **Target 1 (Distributed Multi-Actor Protocol): Federation Event-Stream Epochs, Sequences, Reconnects & Gateway Relay**  
   - **Code:** `apps/desktop/src/main/federation/federation-runtime.ts` (`sendDesiredEventSubscription`, `applyEventSubscription`, `sendBackendEventToSubscriber`, `publishRemoteBackendEvent`, `removeEventSubscriptionsForPeer`, `replayRelayedEventSubscriptions`, `hasNavigationSubscription`).  
   - **Why selected:** True three-actor distributed protocol (**Viewer ↔ Gateway Relay ↔ Owner**) with epochs, monotonic sequences, `subscriptionId` fencing, `retainedStream` vs. fresh-epoch branching, `previousNavigationCursor` continuity proofs (`#3963`), packet loss gap recovery, and gateway disconnect/reconnect replay. Ideal stress test for Quint + trace validation.

2. **Target 2 (Single-Owner Async Concurrency & Stale-Read Fencing): Codex Provider Ingress Status Sequencing & Turn Readiness**  
   - **Code:** `apps/desktop/src/main/app-server/codex-thread-activity.ts` + `registry-turn-state.ts` + `backend-registry.ts` (PRs `#5064` and `#5096`).  
   - **Why selected:** Suffered back-to-back production bugs one day apart (`#5064` Dec 4 → `#5096` Dec 5) spanning **both** a pure reducer (`statusWatermark` vs. `lifecycleStatusWatermark`, read-only snapshot asserting `"active"`) **and** async `await` glue (`observeTurnThreadState` / `observeTurnListeners` post-await stale idle fan-out clearing mid-turn thinking). Exposes the exact boundary where pure-spec modeling stops and real-code DST shines.

---

## 3. Working Proof-of-Concept Artifacts

All PoC files live in this worktree without modifying production code or workspace manifests:

| Artifact | Purpose |
| --- | --- |
| [`docs/eval-quint-vs-dst/federation_event_stream.qnt`](federation_event_stream.qnt) | Formal Quint spec of Viewer ↔ Gateway ↔ Owner event-stream epochs, `retainedStream`, `previousNavigationCursor`, gap recovery, and gateway reconnect with 4 safety invariants. |
| [`docs/eval-quint-vs-dst/codex_status_ingress.qnt`](codex_status_ingress.qnt) | Formal Quint spec of Codex ingress status sequencing, `statusWatermark` vs. `lifecycleStatusWatermark`, stale `thread/read`, and post-await listener fan-out (`#5064` & `#5096`). |
| [`docs/eval-quint-vs-dst/validate-trace.mjs`](validate-trace.mjs) | Trace validator compiling real TypeScript Vitest JSON traces into a Quint `run` replay module and running `quint test --backend typescript` to detect spec-vs-code drift. |
| [`apps/desktop/src/main/__tests__/helpers/dst-kit.ts`](../../apps/desktop/src/main/__tests__/helpers/dst-kit.ts) | Shared zero-dependency DST primitives (`createSimulatedClock`, `SimulatedEnvelopeQueue`, `drainSchedulerUntil`, `dstRunCount`). |
| [`apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts`](../../apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts) | Single-process DST harness driving **3 real `DesktopFederationRuntime` instances** under `fc.scheduler`, seeded virtual clock, and fault-injecting network (reorder, drop, duplicate, gateway disconnect/reconnect), plus JSON trace export. |
| [`apps/desktop/src/main/__tests__/codex-status-ingress.dst.property.test.ts`](../../apps/desktop/src/main/__tests__/codex-status-ingress.dst.property.test.ts) | Single-process DST harness driving the **real `DesktopBackendRegistry`** with `fc.scheduler` wrapping RPCs, overlay reads, and `withThreadMessageContext` awaits, plus a pre-`#5096` reducer oracle verification. |
| [`.agents/skills/dst-state-machine-audit/SKILL.md`](../../.agents/skills/dst-state-machine-audit/SKILL.md) | In-repo skill guiding proactive DST audits across PwrAgent's stateful engines (plus optional design-time Quint protocol checks). |

### Reproducing the Spike Locally

Quint was installed strictly in the gitignored directory `.local/quint-eval/` (`npm --prefix .local/quint-eval install --no-save @informalsystems/quint@0.35.0`):

```bash
# 1. Typecheck & simulate Quint specs (TypeScript or Rust backend)
.local/quint-eval/node_modules/.bin/quint typecheck docs/eval-quint-vs-dst/federation_event_stream.qnt
.local/quint-eval/node_modules/.bin/quint run --backend rust --n-threads 4 --max-samples 50000 --max-steps 40 --invariant allInvariants docs/eval-quint-vs-dst/federation_event_stream.qnt
.local/quint-eval/node_modules/.bin/quint verify --max-steps 7 --invariant allInvariants docs/eval-quint-vs-dst/codex_status_ingress.qnt

# 2. Run single-process DST harnesses & export real DesktopFederationRuntime trace
EXPORT_QUINT_TRACE=1 pnpm test apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts --maxWorkers=2
pnpm test apps/desktop/src/main/__tests__/codex-status-ingress.dst.property.test.ts --maxWorkers=2

# 3. Validate the real TypeScript trace against the formal Quint specification
node docs/eval-quint-vs-dst/validate-trace.mjs .local/quint-eval/federation-trace.json
```

---

## 4. Empirical Measurements & Live Findings

All measurements were recorded on this Apple Silicon macOS host (Node v24.22.1, pnpm 12.13.0, OpenJDK, `@informalsystems/quint@0.35.0`).

| Experiment | Engine / Target | Backend / Tool | Result | Wall Time / Throughput |
| --- | --- | --- | --- | --- |
| Quint simulation (2k × 25 steps) | Federation event stream | `quint run --backend typescript` | Passed (`allInvariants`) | 4,835 ms (~414 traces/s) |
| Quint simulation (50k × 40 steps = 2M steps) | Federation event stream | `quint run --backend rust --n-threads 4` | Passed (`allInvariants`) | 10,564 ms (~4,733 traces/s) |
| Quint witness reachability (`delivered >= 3`, `epoch >= 3`) | Federation event stream | `quint run --backend typescript` | Reached both witnesses | 6.7 s / 11.6 s (~360 traces/s) |
| Broken `previousNavigationCursor` mutant | Federation event stream | `quint run --backend rust --n-threads 4` | **Caught** in 4,484 samples | 809 ms (~5,857 traces/s) |
| Quint simulation (3k × 25 steps) | Codex ingress (`#5064`/`#5096`) | `quint run --backend typescript` | Passed (`allInvariants`) | 5,360 ms (~560 traces/s) |
| Exhaustive symbolic SMT proof (7 steps) | Codex ingress (`#5064`/`#5096`) | `quint verify` (Apalache 0.62.4 + Z3) | Proved `NoError` | 8,894 ms |
| Pre-`#5096` stale `read_active` mutant | Codex ingress | `quint run --backend typescript` | **Caught** in 320 samples | 507 ms |
| Pre-`#5096` post-await idle fan-out mutant | Codex ingress | `quint run --backend typescript` (500 samples) | **Missed** (low random hit rate) | 732 ms |
| Pre-`#5096` post-await idle fan-out mutant | Codex ingress | `quint run --backend rust` (4 threads) | **Caught** in 2,843 samples | 232 ms (~12,276 traces/s) |
| Pre-`#5096` post-await idle fan-out mutant | Codex ingress | `quint verify --max-steps 9` (Apalache) | **Caught** exhaustively | 21,332 ms |
| **Trace validation (27 real TS steps — clean)** | Real `DesktopFederationRuntime` | `validate-trace.mjs` + `quint test --backend typescript` | **Passed** (all 27 steps & states matched) | 1,350 ms total (28 ms test eval) |
| **Trace validation (organic drift on first run!)** | Real `DesktopFederationRuntime` | `validate-trace.mjs` | **Caught real spec-vs-code drift at step 3** (`hasNavigationSubscription` requires `remote-thread-summary-cache` consumer & `connectedPeerTargets`) | 1,170 ms |
| **Trace validation (injected epoch drift at step 10)** | Real `DesktopFederationRuntime` | `validate-trace.mjs` | **Caught** at step 10 | 1,144 ms |
| **Single-process DST (35 fault-injected schedules)** | 3 real `DesktopFederationRuntime` instances | Vitest + `fast-check` (`fc.scheduler`) | Passed all invariants | **28 ms** test time (1.42 s Vitest total) |
| **Single-process DST (20 async schedules + 100 reducer runs)** | Real `DesktopBackendRegistry` + `codex-thread-activity` | Vitest + `fast-check` (`fc.scheduler`) | Passed fixed; **caught pre-`#5096` mutant immediately** | **185 ms** test time (1.43 s Vitest total) |

### Key Empirical Takeaways

1. **Symbolic SMT checking (`quint verify`) found a 9-step interleaving that 500-sample random simulation missed**, while Quint's **Rust simulator** found the same bug in **232 ms** because 12k+ traces/s overwhelms the rarity of a 9-step schedule. This directly informs DST too: running **extended-seed DST (500–2,000 runs) in a nightly/scheduled job** closes the random-sampling tail without slowing PR CI!
2. **Trace validation genuinely caught spec-vs-code drift on our very first run** (before we staged any mutation): our Quint spec assumed `hasNavigationSubscription` became `true` for any consumer subscribing to `"navigation"`, whereas the real `DesktopFederationRuntime` gates it strictly on `REMOTE_THREAD_SUMMARY_EVENT_CONSUMER_ID` (`"remote-thread-summary-cache"`) and `connectedPeerTargets()`.
3. **Single-process DST over real TypeScript runs 10×–100× faster than Apalache and fits PwrAgent's `< 200 ms` CI property budget** (28 ms for Federation DST, 185 ms for Codex `DesktopBackendRegistry` DST).

---

## 5. Head-to-Head Comparison

### 5.1 Bug-Finding Power Against Real Historical Bugs (`#4676`–`#5193`)

Mapping the 16 concrete PRs from the audit across all four high-churn engines:

| Bug Class / Historical PRs | Quint Spec Alone | Quint + Trace Validation | Proactive Single-Process DST (`fc.scheduler` + Faults) |
| --- | --- | --- | --- |
| **Federation epoch / cursor / reconnect / peer labels** (`#3963`, `#5095`, `federation-runtime.ts`) | **Strong** for protocol logic (`previousNavigationCursor`, epoch retention, relay replay) | **Strong** if trace hooks cover peer directory + event stream | **Strong** — tests real `DesktopFederationRuntime` + `FederationRouter` directly, including `remotePeerDirectory` label updates (`#5095`) |
| **Codex / ACP / Claude ingress & async `await` races** (`#5064`, `#5096`, `#5146`, `#5132`) | **Partial** — catches watermark math, but **only** catches `#5096` post-await fan-out if the spec author already knew to model that exact `await` yield point! | **Partial** — only validates modeled transitions; misses unmodeled glue code | **Very Strong** — wrapping async ports in `fc.scheduler` automatically explores interleavings across *every* real `await` in `backend-registry.ts` / `acp-client.ts` |
| **Navigation optimistic-mutation fencing & stale pages** (`#5063`, `useThreadNavigation.ts`) | **Moderate** — models sequence/epoch fencing abstractly | **Weak** — heavy projection glue for React/window-query state | **Very Strong** — real `navigation-optimistic-overlay.ts` + async page fetches under `fc.scheduler` |
| **Turn Queue / Review Gating / Archive / Clock Jumps** (`#5040`, `#5053`, `#5031`, `#4950`, `#5093`) | **Moderate** — good for hold/release rules, clumsy for wall-clock/monotonic-clock jump arithmetic (`#5053`) | **Weak-Moderate** — high glue cost across `ThreadTurnQueue`, `ManagedReviewService`, and worktree locks | **Very Strong** — real `ThreadTurnQueue`, `turn-recovery-lifecycle.ts`, and `ManagedReviewService` with injected clocks (including backward jumps!) and `fc.scheduler` |
| **Factory Delivery Loop / Snapshot / Capability Gating** (`#5142`, `#5135`, `#5066`, `#5061`, `#5055`) | **Weak-Moderate** — business rules change weekly across Linear/GitHub/worktrees/UI | **Weak** — spec churn would match or exceed code churn | **Strong** — stateful `fc.commands` + fake Git/Linear/PR oracle over real Factory coordinator |

**Crucial Insight:** In PwrAgent, **>70% of stateful bugs live at the seam between pure state transitions and async TypeScript glue** (`await` yield points, partial error recovery, multi-service wiring, stale RPC reads returning after local mutations). A Quint spec only finds bugs inside the abstraction you wrote; **proactive DST executes the real TypeScript code and its real `await` suspension points**.

### 5.2 Spec-vs-Code Drift Resistance

- **Quint alone:** **Poor.** Without automated enforcement, `.qnt` files rot within weeks on high-churn modules like `federation-runtime.ts` (9,803 LOC) or `backend-registry.ts` (27k+ LOC).
- **Quint + Trace Validation:** **Good, at high maintenance tax.** Proved effective in our PoC (caught both organic and injected drift). However, every action requires:
  1. Extracting an internal state projection from private class fields (`receivedEventStreams`, `incomingEventSubscriptions`),
  2. Mapping nondeterministic runtime identifiers (`randomUUID()` epochs/subIds) into deterministic spec integers,
  3. Keeping action signatures in lockstep between the TypeScript exporter, `validate-trace.mjs`, and `.qnt`.
  Furthermore, trace validation only validates paths that the test harness executes — meaning **you already have to build a DST/MBT harness anyway** to get high-value traces!
- **Single-Process DST:** **Near-zero drift.** There is no separate language or duplicate state machine to drift; invariants assert properties directly over the production TypeScript classes and public/observable contracts.

### 5.3 Runtime & CI Budget Fit

PwrAgent runs unit tests across **Linux, macOS, and Windows** on every PR, with a checked-in property budget (`pnpm lint:property-budget`, target `< 200 ms` per file on Linux; `docs/property-model-oracle-testing.md`).

- **Single-Process DST:**
  - Federation DST: **28 ms**; Codex DST: **185 ms** — fits straight into the existing `desktop-main` Vitest suite across Linux/macOS/Windows with zero new CI infrastructure.
  - Supports deterministic replay via `fc.assert(prop, { seed, path })` and optional extended search via `MBT_RUNS=500` in a nightly workflow.
- **Quint / Apalache:**
  - `quint run --backend typescript` is pure Node (~400–600 traces/s), 5–10 s per spec — too slow for per-PR `< 200 ms` unit suites unless separated into a dedicated CI job.
  - `quint run --backend rust` (4,700–12,200 traces/s) and `quint verify` (Apalache, 9–21 s) **auto-download prebuilt binaries from GitHub Releases into `~/.quint/` on first invocation** (`rust-evaluator-v0.8.0`, `apalache-dist-0.62.4`), and Apalache spawns a JVM gRPC server (requires JDK 17+, emits `_apalache-out/`). Requiring that across 3 OS runners adds caching, supply-chain pinning, and flake surface.

### 5.4 Developer Onboarding & Ergonomics

- **Quint:** Dramatically more approachable than raw TLA+ (TypeScript-like types, IDE-friendly syntax, built-in type & effect checker, no PlusCal translation). Still carries real friction observed during this spike:
  - Subtle operator precedence (`viewerNavSubSent' = (canSend and wantNav)` fails typechecking without parens).
  - Verbose frame conditions: every Quint action must explicitly assign `x' = x` for every unchanged state variable (25–30 boilerplate lines per action in `federation_event_stream.qnt`).
  - Opaque trace-validation failure output: `Error [QNT508]: Expect condition does not hold true` highlights the entire `.then(...).expect(...)` chain from `init` without printing which field diverged unless re-run with `--verbosity=3` and manually diffed.
- **Single-Process DST:** 100% TypeScript + Vitest + `fast-check` — tools every PwrAgent contributor and coding agent already uses daily, with native IDE debugging, breakpoints, stack traces, and automatic `fast-check` shrinking to minimal counterexamples.

### 5.5 Third-Party Licensing & Supply-Chain Audit

Per `docs/third-party-license-notices.md` and `scripts/check-third-party-license-allowlist.mjs`:

| Tool / Dependency | License(s) | Shipped? | `licenses:check` / Policy Impact | Supply-Chain Notes |
| --- | --- | --- | --- | --- |
| `fast-check` (4.10.2 / 4.11.0) + `pure-rand` | **MIT** | No (`devDependency`) | Already pinned & compliant. Zero new dependencies. | Zero install scripts, zero external binary downloads. |
| `@informalsystems/quint@0.35.0` (79 npm packages audited) | **100% permissive:** MIT (48), BSD-3-Clause (11), ISC (11), Apache-2.0 (4), BlueOak-1.0.0 (4), plus root `"Apache 2.0"` (non-SPDX space) | No (dev/CI only) | Zero copyleft / source-available licenses. Non-shipped `devDependency` outside `NOTICE_DEV_DEPENDENCIES` does not affect `THIRD_PARTY_LICENSES`. Published `2026-11-27` (clears 7-day `minimumReleaseAge`). | Pulls `protobufjs@7.6.6` (postinstall script). First use of `--backend rust` or `quint verify` auto-downloads unpinned GitHub release archives (`rust-evaluator-v0.8.0`, `apalache-dist-0.62.4`) into `~/.quint/`. |
| Apalache `0.62.4` + Z3 | **Apache-2.0** + **MIT** (Z3) | No (CI/dev only) | Permissive. Host JDK (OpenJDK) is a dev/CI host tool, never shipped. | ~80+ MB JVM distribution + gRPC server on port 8822; `protobuf` pre-22 gencode warning logged on startup. |
| TLC (TLA+ Tools) | **MIT** | No (CI/dev only) | Permissive; requires JVM. | Mature, explicit-state BFS (great for liveness/temporal properties), steeper TLA+ syntax learning curve. |
| **Lean 4** (and Quint `--backend veil`) | **Apache-2.0** | No | Permissive, but **ruled out on ROI** (multi-week proof burden for moving TypeScript targets). | Downloads Lean toolchain (`elan`) + builds Veil. |
| **Coq / Rocq** | **LGPL-2.1-only** | No | **Ruled out** on both ROI and PwrAgent's strict anti-LGPL policy hygiene. | Heavy OCaml/opam toolchain, no TypeScript extraction. |

---

## 6. Concrete Adoption Recommendations for PwrAgent

### Priority 1 (Immediate, Highest ROI): Standardize Proactive Single-Process DST

Build a tiny, shared test-only DST toolkit (zero new npm dependencies, built on existing `fast-check` + Vitest) and deploy it proactively on the four highest-churn engines:

1. **Shared DST Primitives (`apps/desktop/src/main/__tests__/helpers/dst-kit.ts`):**
   - `SimulatedClock` (monotonic + injectable forward/backward clock jumps — would have caught `#5053` before shipping).
   - `SimulatedNetwork<TEnvelope>` (in-memory multi-peer router supporting deterministic reorder, drop, duplicate, and link disconnect/reconnect — modeled on `FederationEventStreamDstHarness` from this spike).
   - `ScheduledPort` helper wrapping async service ports/stores in `fc.scheduler` with deterministic `drainUntil`.
2. **Target the 4 High-Churn Engines Proactively (not reactively after bugs hit):**
   - **Federation Event Stream & Directory/Peer-Label Sync:** Extend `federation-event-stream.dst.property.test.ts` to cover direct + gateway relay, `previousNavigationCursor`, `directory_set` / `todo_feed` watches, and peer label replacement (`#5095`).
   - **Harness Provider Ingress (Codex, Claude, ACP):** Generalize `codex-status-ingress.dst.property.test.ts` across all three providers (`backend-registry.ts`, `acp-backend-adapter.ts`, `claude-backend.ts`) so *every* async boundary (`overlayStore`, `readThread`, `withThreadMessageContext`, session operations `#5146`) is under `fc.scheduler` with universal readiness/thinking/history invariants (`#5064`, `#5096`, `#5132`).
   - **Turn Queue + Managed Review + Archive/Settle + Recovery:** Combine `ThreadTurnQueue`, `turn-recovery-lifecycle`, and `ManagedReviewService` in one single-process DST harness with backward/forward clock jumps and concurrent review/auto-fix/archive commands (`#5040`, `#5053`, `#5031`, `#4950`).
   - **Factory Delivery Loop & Navigation Optimistic Overlay:** Run stateful `fc.commands` + `fc.scheduler` against real `navigation-optimistic-overlay.ts` (`#5063`) and Factory delivery loop coordinators (`#5135`, `#5142`, `#5055`) with an in-memory Git/PR/Linear oracle.
3. **Add a Nightly / Scheduled Extended-Seed DST Job:**
   - Keep PR CI runs at `numRuns: 10–35` (`< 200 ms` per file, honoring `pnpm lint:property-budget`).
   - Run a scheduled nightly GitHub Action with `MBT_RUNS=500`–`2000` across DST suites to catch rare 8–10 step interleavings (the exact tail where 500-sample random runs missed our pre-`#5096` fan-out mutant while 2,843 samples caught it!).

### Priority 2 (Selective, Design-Time Only): Quint for New Distributed Wire Protocols

- **When to reach for Quint:** Before implementing a **new or substantially redesigned multi-machine protocol** (e.g., Federation v2 multi-hop routing, cross-machine thread handoff state machines, distributed leases/locks, or consensus/failover schemes).
- **How to use it:** Write a 150–300 line `.qnt` spec during RFC/design review, run `quint run --backend rust` (50k+ traces) and `quint verify` (Apalache SMT) locally to verify safety invariants and witness reachability *before* writing TypeScript, and check the `.qnt` file in next to the architecture doc as a design reference.
- **What NOT to do:** Do **not** add `@informalsystems/quint` or Apalache to PR CI or build trace-validation bridges for single-process TypeScript glue engines. The maintenance tax of keeping trace projection glue synchronized with fast-moving application code outweighs the marginal benefit once proactive DST is in place.

### Priority 3 (Explicitly Rule Out)

- **Do not adopt Lean 4 or Coq/Rocq** for PwrAgent product verification.
- **Do not replace `fast-check` DST with Quint specs** for `DesktopBackendRegistry`, `ThreadTurnQueue`, `useThreadNavigation`, or Factory orchestration.
