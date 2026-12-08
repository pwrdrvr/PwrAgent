# Evaluation Report: Scoped Mutation Testing (StrykerJS) & SMT Policy Proofs (Z3 vs. Exhaustive Combinatorial Matrices)

**Date:** 2026-12-08  
**Scope:** Two focused tool spikes + working proofs-of-concept against real PwrAgent boundary mappers and isolation/access policies (`main` at `d79dc4785`). Zero production code or workspace manifests (`package.json`, `pnpm-lock.yaml`) were modified.

---

## 1. Executive Summary & Go / No-Go Verdict

An audit of 500 merged PRs on `main` (`#4676`–`#5193`, 264 runtime product fixes) identified two recurring verification blind spots despite 1,226 `fast-check` property tests:
1. **Silent single-line omissions & untested branches in boundary mappers** (e.g., dropping `rendererImageParts` in `publishRemoteBackendEvent`, skipping `typeof record.text === "string"` branches in `transcript-images.ts`).
2. **Policy, scoping, and isolation bugs (14 of 264 product bugs, 5.3%)** — including local app/harness update notices leaking into remote Federation viewer windows twice in 10 days (`#5037`, `#5070`), Token Miser app-scoping (`#5183`), Factory linked-thread read scoping (`#5109`), Antigravity sandbox/approval scoping (`#5039`, `#4981`, `#4854`), and messaging RBAC bound-reply access (`#5089`).

### Bottom-Line Go / No-Go Recommendation

| Approach | Verdict | Exact Scope, Cadence & Rationale |
| --- | --- | --- |
| **StrykerJS + Vitest (`@stryker-mutator/core` + `@stryker-mutator/vitest-runner`)** | **GO — Scoped / Opt-In & Nightly Only** (NOT a blocking PR gate, NOT full-file on monoliths) | **High real bug-finding signal:** Even after `#5195`/`#5202`/`#5206`, Stryker immediately exposed real untested security/correctness guards across all 4 boundary targets (untested prototype-pollution blocklist, missing LRU eviction coverage, dropped `skills`/`durationMs` and deleted `completedReasoning` emit in ACP, unfiltered non-image parts in ACP, untested `ownerFlushed` and `navigationContinuous` flags in Federation, and untested `typeof record.text === "string"` fallback in `transcript-images.ts`). **However**, full-file runs on PwrAgent's monoliths produce **16,210 mutants** (~1–3 hours), Stryker 10.1.1 + Vitest 5.1.1 has a **static-mutant non-activation bug** (`ignoreStatic: true` required), and ~25–35% of survivors are equivalent noise. **Deploy as a line/diff-scoped nightly or on-demand boundary-mapper audit** (`--mutate file.ts:start-end` + `--incremental`, 52s–2m29s per ~150-line slice; 17s warm incremental). |
| **Exhaustive TypeScript Combinatorial Policy Matrices + Compile-Time `satisfies` Tables (Vitest, zero new deps)** | **GO — Adopt Immediately (Highest ROI for Isolation/Policy Bugs)** | Directly executes real production TypeScript over **100% of finite policy domains** (all 15 `WindowKind`s × viewer state, all 18 local-only channels, all 180+ `FEDERATION_BACKEND_METHODS` × all 6 `FederationProtocolEnvelope` kinds × roles × relay states, all 72 Federation session states, and 1,920 built-in RBAC combinations) in **40 ms total** with **zero new dependencies** and **zero spec-vs-code drift**. Combined with compile-time exhaustive channel/IPC scope tables (`as const satisfies Record<..., Scope>`), this directly prevents repeats of `#5037` and `#5070`. |
| **Z3 SMT Solver (`z3-solver` WASM)** | **NO-GO for Standing CI / Routine Policies; Optional Design-Time Only for Symbolic Policy Engines** | Technically fast (**50 ms WASM init, 6–63 ms per proof**) and genuinely superior when reasoning symbolically over huge/unbounded domains (proved 4 universal RBAC/double-gate/remote-reply invariants over all **$2^{105}$** arbitrary 35-bit custom role definitions simultaneously in **36.8 ms**, and synthesized the exact pre-`#5089` counterexample in **13.0 ms**). **However**, just like Quint in `docs/eval-quint-vs-dst/REPORT.md`, Z3 requires translating TypeScript into a separate SMT model — introducing **spec-vs-code drift**. It would **not** have prevented `#5037` or `#5070` (which occurred because newly added IPC channels/handlers bypassed centralized registration), and adds a **37 MB WASM binary** to every worktree install if placed in root `devDependencies`. |

---

## 2. Spike 1: Scoped StrykerJS + Vitest 5 on High-Churn Boundary Modules

### 2.1 Experimental Setup
StrykerJS (`@stryker-mutator/core@10.1.1` + `@stryker-mutator/vitest-runner@10.1.1`) was installed cleanly in gitignored `.local/stryker-eval/` and executed against PwrAgent's real `vitest.workspace.mts` (Vitest `5.1.1`, Node `v24.22.1`, Apple Silicon macOS, `--concurrency 3` within the 4-CPU local checkout budget).

### 2.2 Empirical Measurements (Full-File Scale vs. Scoped Boundary Slices)

| Target Module / Slice | Lines Mutated | Total Mutants | Killed | Timeout | Survived | No Cov | Mutation Score (Total / Covered) | Avg Tests / Mutant | Wall Time (3 workers) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `federation-event-stream.ts` (full module, cold) | 261 | 415 | 243 | 4 | 147 *(incl. 7 static)* | 21 | **59.52% / 62.69%** | 3.94 | **2m 11s** |
| `federation-event-stream.ts` (warm `--incremental`, 0 diff) | 261 | 415 | 243 | 4 | 147 | 21 | **59.52% / 62.69%** | 3.94 | **17s** *(7.7× faster)* |
| `transcript-images.ts` (`sanitizeFederatedRendererImageParts` L516–571, `shouldMaterializeLiveTranscriptImageEvent` + `materializeTranscriptImageEventForRenderer` L778–863) | 142 | 299 | 149 | 0 | 79 | 71 | **49.83% / 65.35%** | 2.42 | **52s** |
| `federation-runtime.ts` (`publishRemoteBackendEvent` L8174–8324) | 151 | 238 | 123 | 0 | 99 | 16 | **51.68% / 55.41%** | 5.43 | **2m 29s** |
| `acp-backend-adapter.ts` (`availableCommands`, `kimiYolo`, `completedReasoning`, `completedAssistantMessage` L5216–5362) | 147 | 156 | 96 | 0 | 46 | 14 | **61.54% / 67.61%** | 4.62 | **1m 17s** |
| **Paired Pool Benchmark** (`federation-event-stream.ts` L59–121, 2 workers): `pool: "forks"` (`vitest.workspace.mts`) vs. `pool: "threads"` (minimal config) | 63 | 107 | 77 | 2 | 28 | 0 | **73.83% / 73.83%** | 2.33 / 2.35 | **47s** (`forks`) vs. **39s** (`threads`, 17% faster) |

**Full-File Monolith Instrumentation Counts (Measured via `--dryRunOnly`):**
- `apps/desktop/src/main/federation/federation-runtime.ts` (9,829 LOC): **8,415 mutants**
- `apps/desktop/src/main/app-server/acp-backend-adapter.ts` (6,185 LOC): **5,788 mutants**
- `apps/desktop/src/main/transcript-images.ts` (2,412 LOC): **2,007 mutants**
- **Combined total for just these 3 files:** **16,210 mutants** → projected **~1.2 to 3.0 hours** on 3 workers (or ~20–45 minutes even on a 16-core runner) if run unscoped!

### 2.3 Concrete Surviving Mutants Revealing Real Test Gaps

Every single scoped run uncovered concrete, actionable test gaps — including security guards, dropped fields, and silent fallback omissions — that survived PwrAgent's existing unit, property, and DST suites:

1. **`apps/desktop/src/main/federation/federation-event-stream.ts`** (tested by 5 suites, 38 tests incl. `boundary-contracts.property.test.ts` & `federation-event-stream.dst.property.test.ts`):
   - **Prototype-pollution guard untested (`L158–160`):** Mutating `["__proto__", "prototype", "constructor"]` → `[]` AND mutating the entire `applyChanges` path-validation `if` to `false` **survived** (`cov: 6`). Deleting the `throw` body (`L159:121 -> {}`) also survived (`cov: 1`).
   - **Array-patch bounds validation untested (`L169–171`):** All bounds checks (`change.start < 0`, `change.deleteCount < 0`, `change.start + change.deleteCount > target.length`) mutated to `false` **survived**.
   - **Memory-cap LRU eviction loop 100% uncovered (`L212–215`):** `while (this.baselines.size && (this.bytes + bytes > this.maxBytes || this.baselines.size >= this.maxEntries))` had **`NoCoverage`** across all 5 suites, and flipping `this.bytes -= ...` → `+=` (`L207`) and `this.bytes += bytes` → `-=` (`L218`) **survived** — a classic case of caps never being crossed in tests.
   - **Decoded `threadId` spoofing check untested (`L248–249`):** Mutating `params.threadId !== event.notification.params.threadId` → `false` **survived**, meaning an accounting patch rewriting `threadId` to another thread would go undetected.
   - **`pickFederatedAgentEventFields` edge cases (`L66–67`):** Mutating `if (value === undefined) continue` → `false` (leaking own `undefined` keys) and `if (key === "relatedReviewTurnId" && !value) continue` → `false` (passing empty-string `relatedReviewTurnId: ""`) both **survived**.
   - **Plan/accounting mutual exclusion (`L239`):** Mutating `(event.planRevision !== undefined || event.planSplice !== undefined) && (event.accountingPatch || !event.stream)` → `false` **survived** (`event.accountingPatch || !event.stream` had `NoCoverage`).

2. **`apps/desktop/src/main/transcript-images.ts`** (`L516–571`, `L778–863`, tested by 5 image/boundary suites):
   - **Exact prompt-cited `typeof record.text === "string"` branches (`L803`, `L823`):** Mutating `typeof record.text === "string" || Array.isArray(record.content)` → `true` (`L803`) AND mutating `messageText = isMessage && typeof record.text === "string" ? record.text : ""` fallback `""` → `"Stryker was here!"` (`L823`) **survived** (`cov: 7`) — no test exercises an `agentMessage` with `content: [image]` and absent/non-string `text`!
   - **Cross-peer `instanceId` spoofing in direct suites (`L539`):** In `sanitizeFederatedRendererImageParts`, mutating `parsed.instanceId !== sourceInstanceId` → `false` **survived** across the 5 image/boundary suites (it is only killed if `federation-live-event-delivery.property.test.ts` is also included — illustrating a real Stryker hazard when `--testFiles` is manually narrowed).
   - **Image dimension/metadata sanitization (`L557–567`):** `part.width > 0` → `>= 0` and `typeof part.width === "number" && Number.isFinite(part.width) && part.width > 0` → `true` **survived** (no test passes `0`, negative, `NaN`, or non-string `alt`/`sourceUrl`).
   - **Uncovered helper & branch (`L778–789`, `L805`):** `shouldMaterializeLiveTranscriptImageEvent` had `NoCoverage` in these 5 suites, and `isImageGeneration = event.backend === "codex" && record.type === "imageGeneration"` survived all mutations (`true`, `false`, `!==`, `""`).

3. **`apps/desktop/src/main/federation/federation-runtime.ts`** (`publishRemoteBackendEvent` `L8174–8324`, tested by 5 federation/parity suites, 33 tests):
   - **Validation that `#5195` & `#5202` closed the `rendererImageParts` drop gap:** Every mutant deleting `rendererImageParts` or `...federatedFields` on lines 8262–8279 was **KILLED**! Only `L8278` (`rendererImageParts !== undefined ? ... : {}` → `true`) survived.
   - **Surviving real gaps in `publishRemoteBackendEvent`:**
     - `params.epoch.length > 128` (`L8186`) mutated to `false` / `>= 128` **survived** (epoch DoS cap untested).
     - `...(navigationContinuous ? { navigationContinuous: true } : {})` (`L8204`) mutated to `{}` and `false` **survived** (even with `federation-event-stream.dst.property.test.ts`!).
     - Unsequenced `planSplice` / `planRevision` rejection (`L8259–8260`) had **`NoCoverage`**.
     - `this.notifyRemoteBackendEventListeners(event)` on `THREAD_TODO_FEED_ACKNOWLEDGED_METHOD` (`L8299`) deleted (`;`) **survived** even with `federation-thread-todo-feed-relay.test.ts` running!
     - `this.remoteThreadSummaryCache?.invalidate(sourceInstanceId, event)` (`L8318–8319`) deleted (`{}`) **survived** (`cov: 4`).
     - `ownerFlushed = notification.params.ownerFlushed === true && isStreamingDeltaMethod(...)` (`L8321`) mutated to `!== true`, `false`, and `true` **survived** (`cov: 18`).

4. **`apps/desktop/src/main/app-server/acp-backend-adapter.ts`** (`L5216–5362`, tested by 4 ACP suites, 200 tests):
   - **Dropped `skills` field (`L5245`):** Mutating `...(session?.availableSkills ? { skills: session.availableSkills } : {})` → `{}` **survived** across all 200 tests!
   - **Deleted `completedReasoning` emission & dropped `durationMs` (`L5296–5315`):** Replacing the entire `if (turnId && !fromSessionLoad && completedReasoning) { await this.emit(...); }` block with `{}` **survived** (`cov: 7`), and dropping `{ durationMs: completedReasoning.durationMs }` → `{}` **survived**!
   - **Missing image-only filter on `completedAssistantMessage.parts` (`L5318–5319`):** Deleting `.filter((part) => part.type === "image")` so non-image parts leak into `item.content` **survived** (`cov: 16`)!
   - **Assistant completion phase branches (`L5324–5328`):** Mutating `update.stopReason !== "cancelled"` → `true`, `updateKind === "agent_thought_chunk"` → `false`, and `updateKind === "agent_message_chunk"` → `false` **survived**.

### 2.4 Critical StrykerJS + Vitest 5 Friction & Caveats Discovered

1. **Static-Mutant Non-Activation Bug on Stryker 10.1.1 + Vitest 5.1.1:**
   - Every static (module-load-time) mutant in `federation-event-stream.ts` (`L4`, `L52–56`, 7/7 mutants) falsely **survived all 38 tests** — including mutating `AGENT_EVENT_FEDERATION_POLICY[key] === "federated"` to `false` (which empties `FEDERATED_AGENT_EVENT_KEYS` and drops every federated field, something `boundary-contracts.property.test.ts` immediately fails on when edited in real source).
   - Running Stryker on `L52–58` alone confirmed `0/6 killed` across 38 tests while wasting 38 seconds re-running the entire suite per static mutant. Setting `ignoreStatic: true` is mandatory for Vitest 5 today, which means **Stryker cannot currently validate top-level constant tables or module-init expressions**.
2. **macOS Symlink Crash (`ENOTSUP`) in Sandbox Copy:**
   - Stryker's default sandbox copies ~7,600 repository files and immediately crashes with `ENOTSUP: copyfile '.claude/skills'` because `.claude/skills` is a directory symlink (required by `AGENTS.md`). `ignorePatterns` MUST exclude `.claude`, `.agents`, `docs`, `evals`, and `**/node_modules`.
3. **`DisableTypeChecksPreprocessor` Babel Parse Noise:**
   - By default Stryker parses every copied `.ts`/`.tsx` file with Babel to strip type annotations; setting `disableTypeChecks: false` avoids unrelated parse warnings and speeds up startup.
4. **Equivalent-Mutant Noise (~25–35% of survivors):**
   - Synthetic internal fields (`summary: "Tool images"`, `pagination: { supportsPagination: false }` in `transcript-images.ts:844-851`), optional-chaining guards on always-present arrays (`activity.details[0]?.images`), and diagnostic labels (`listingDiagnostics.recordLaunchDelivery("receive", ...)`) generate unkillable or low-value survivors. This rules out a naive hard mutation-score threshold on PRs; human/agent review of surviving mutants on changed boundary hunks is the right consumption model.
5. **Narrow `--testFiles` False-Survivor Risk:**
   - Passing explicit `--testFiles` keeps runtime under 2.5 minutes, but omitting a cross-cutting test file (e.g., `federation-runtime.test.ts` or `federation-live-event-delivery.property.test.ts`) turns killed mutants into false survivors. Conversely, `vitest.related: true` across a 3,600-test monorepo pulls in dozens of slow integration files. Best practice: maintain a small explicit mapping from high-risk boundary files to their owning unit + property + parity test suites.

---

## 3. Spike 2: Z3 (`z3-solver`) vs. Exhaustive Combinatorial Matrices vs. `fast-check`

### 3.1 Three Real PwrAgent Policy Domains Evaluated
We implemented working PoCs across three real PwrAgent policy/isolation surfaces and compared **Z3 SMT (`docs/eval-stryker-and-z3/z3-policy-proofs.mjs`)**, **Exhaustive TypeScript Combinatorial Matrices (`apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts`)**, and **existing `fast-check` tests**:

| Policy Domain | Existing `fast-check` Coverage | Exhaustive TS Matrix (Real Production Code in Vitest) | Z3 SMT (`z3-solver@5.4.1` WASM Model) |
| --- | --- | --- | --- |
| **1. Remote Viewer Broadcast & IPC Isolation** (`#5037`, `#5070`, `main-window-channels.ts`, `window-channels.ts`, `grok-setup.ts`) | `harness-update-federation-isolation.property.test.ts` samples random Grok/Antigravity actions + progress events; **reactively added after 2 leaks in 10 days**. | **17 ms** — exhaustively tests **all 15 `WindowKind`s × 2 viewer states (30 cases)** + **all 18 local-only push channels** directly on `mainWindowEventChannels` & `window-channels.ts`. Zero drift. | **62.9 ms** (UNSAT proof of fixed model) + **33.0 ms** (SAT counterexample catching pre-`#5070` partial guard: `isViewer=true, grokAction=read`). Requires manual model mirror. |
| **2. Owner Egress & Federation Session Policy** (`owner-egress-policy.ts`, `federation-egress.ts`, `federation-policy.ts`) | `owner-egress-policy.property.test.ts` runs 100 random `fast-check` draws over **only 5 request methods** (`30` total points); **never tests `notification`, `blob_chunk`, `response`, `error`, `service_data`, or 175+ `FEDERATION_BACKEND_METHODS`**. | **15 ms (egress) + 1 ms (session)** — exhaustively runs **1,182+ real `installOwnerEgressPolicy` cases** (all 180+ `FEDERATION_BACKEND_METHODS` + allowed/unknown methods × all **6** `FederationProtocolEnvelope` kinds × 3 roles × 2 relay states) + **all 72** `evaluateFederationSessionPolicy` combinations. | **6.3 ms** (UNSAT proof of fixed egress) + **7.4 ms** (SAT counterexample catching missing `blob_chunk` check). Manual mirror of `assertFederationEgress`. |
| **3. Messaging RBAC + Full-Access Double-Gate + Remote Bound-Reply** (`#5089`, `packages/shared/src/contracts/rbac.ts`, `messaging-access-control.ts`) | `messaging-access-admission.property.test.ts` & `messaging-full-access-authorization.property.test.ts` sample random inputs. | **5 ms** — exhaustively verifies **1,920** finite combinations (`BUILT_IN_ROLES × 4 subject kinds × 3 platforms × 2 actors × 2 convs × 4 admittedVia`) directly on real `resolveEffectivePermissions`. Cannot enumerate arbitrary 35-bit custom roles. | **36.8 ms** (UNSAT proof across **all $2^{105}$** arbitrary 3×35-bit custom role assignments simultaneously!) + **13.0 ms** (SAT counterexample catching exact pre-`#5089` stale `cachedTargetThreadMode` bypass: `resolvedTurnMode=2, cachedTargetThreadMode=0, allowEscalation=false`). |
| **Total Wall-Clock Runtime** | ~150–400 ms per `.property.test.ts` file | **40 ms test time** (452 ms full Vitest run) for **3,200+ exhaustive real-code checks** | **50.1 ms WASM init + 159.4 ms proofs = 209.5 ms total** |

### 3.2 Key Architectural Takeaway: Why Z3 Would NOT Have Stopped `#5037` / `#5070`
Look closely at *why* local update notices leaked into remote viewer windows twice in 10 days (`#5037` Dec 3 → `#5070` Dec 4):
- It was **not** a subtle boolean-satisfiability puzzle over a complex rule set.
- It was an **unclassified surface-area leak**: `grok-setup.ts` guarded 2 of 6 actions (`read-external-update`, `update-external`) and forgot the other 4; `antigravity-setup.ts`, 5 channels in `settings.ts`, and 2 broadcast helpers (`codex-user-update.ts`, `managed-runtime-progress-broadcast.ts`) had no `isFederationWindowWebContents` check at all.
- A Z3 script only checks the channels/actions you remember to type into the Z3 script. If a contributor adds a new local-only IPC handler and forgets to add it to the Z3 model, **Z3 still prints `UNSAT (PROVED)`**!
- By contrast, the pattern PwrAgent already adopted in `#5202` (`AGENT_EVENT_FEDERATION_POLICY as const satisfies Record<keyof AgentEvent, ...>`) and `#5206` (`FEDERATION_THREAD_READ_REQUEST_POLICY`) solves this class of bug **at compile time + in 40 ms Vitest matrices**:
  1. Require every desktop IPC channel (`apps/desktop/src/shared/ipc.ts`) and push channel to be classified in an exhaustive `satisfies Record<DesktopIpcChannel, "local_only" | "viewer_scoped" | "shared">` table.
  2. Enforce `"local_only"` automatically in a single IPC wrapper (`handleLocalOnlyIpc` / `broadcastLocalOnly`) instead of repeating `if (isFederationWindowWebContents(event.sender))` across 15 files.
  3. Back every finite policy function (`mainWindowEventChannels`, `installOwnerEgressPolicy`, `evaluateFederationSessionPolicy`, `resolveEffectivePermissions`, `antigravity` sandbox/approval matrices) with a **deterministic exhaustive TypeScript matrix** (rather than `fast-check` random sampling over a 30-point space!).

**When Z3 DOES earn its keep:** Only if PwrAgent introduces a genuinely symbolic policy language (e.g., arbitrary custom RBAC with allow+deny rules, role inheritance/hierarchy, wildcard resource scopes, or multi-hop Federation delegation where the rule space exceeds $10^5$ configurations and cannot be enumerated directly). Even then, use Z3 as a **design-time / on-demand audit tool** (like Quint), not a mandatory `devDependency` in every worktree.

---

## 4. Third-Party Licensing, Supply-Chain Maturity & Maintenance Audit

Audited directly against `docs/third-party-license-notices.md`, `scripts/check-third-party-license-allowlist.mjs`, `pnpm-workspace.yaml` (`minimumReleaseAge: 10080` = 7 days), and verified with `pnpm licenses:check` (702 production packages + 1 shipped devDependency: passed).

| Candidate Package(s) | Top-Level License | Publish Date vs. `minimumReleaseAge` (7d as of 2026-12-08) | Transitive Footprint | Transitive Licenses & Install Scripts | `pnpm licenses:check` & Maintenance Impact |
| --- | --- | --- | --- | --- | --- |
| `@stryker-mutator/core@10.1.1` + `@stryker-mutator/vitest-runner@10.1.1` | **Apache-2.0** | `2026-10-23` (**passes** 7-day window cleanly) | **213 packages, 97 MB** on disk | MIT (177), Apache-2.0 (17), ISC (10), BSD-3-Clause (4), **MPL-2.0 (2: `lightningcss`)**, BlueOak-1.0.0 (1: `minimatch@10.2.6`), 0BSD (1), **CC-BY-4.0 (1: `caniuse-lite`)**. **Zero GPL/AGPL/LGPL/BSL/SSPL. Zero install scripts.** | Dev-only (not shipped, outside `NOTICE_DEV_DEPENDENCIES`), so `pnpm licenses:check` passes untouched. **Note:** `CC-BY-4.0` is not on the shipped allowlist; Stryker must remain strictly dev/CI-only. Adds 213 packages to Dependabot/audit surface if added to root `package.json`; can be isolated in a dedicated CI workflow or optional tooling package to keep every developer worktree `pnpm install` lean. |
| `z3-solver@5.4.1` *(latest is `5.5.0`)* | **MIT** | `5.5.0` (`2026-12-05`) & `5.4.2` (`2026-12-03`) **FAIL** 7-day window; **`5.4.1` (`2026-11-11`) passes** | **3 packages, 39 MB** on disk (**37 MB `z3-built.wasm`**) | MIT (2: `z3-solver`, `async-mutex`), 0BSD (1: `tslib`). **Zero copyleft. Zero install scripts.** | 100% permissive, dev-only (`pnpm licenses:check` untouched). Main cost is **37 MB WASM per worktree `pnpm install`** (PwrAgent enforces separate `node_modules` per worktree) plus ongoing maintenance of separate SMT models that drift from TypeScript. |
| **Exhaustive TS Policy Matrices** (Vitest + TypeScript `satisfies`) | **MIT** (first-party) | N/A | **0 packages, 0 MB** | None | **Zero** licensing, supply-chain, install-size, or spec-drift overhead. |

---

## 5. Working Proof-of-Concept Artifacts in This Worktree

| Artifact | Purpose & How to Run |
| --- | --- |
| [`docs/eval-stryker-and-z3/stryker.poc.config.mjs`](stryker.poc.config.mjs) | Reproducible scoped StrykerJS + Vitest 5 config (handles `.claude/skills` symlink ignore, `pool: "forks"`, `ignoreStatic: true`, `disableTypeChecks: false`, and `--mutate` line-range slicing). |
| [`docs/eval-stryker-and-z3/z3-policy-proofs.mjs`](z3-policy-proofs.mjs) | Working Z3 SMT proofs + historical bug counterexample generators (`#5070`, missing `blob_chunk`, and `#5089` over $2^{105}$ symbolic 35-bit custom RBAC roles). Run via `node docs/eval-stryker-and-z3/z3-policy-proofs.mjs` after installing `z3-solver@5.4.1` in `.local/z3-eval`. |
| [`apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts`](../../apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts) | Working zero-dependency exhaustive combinatorial matrix test running directly against real `mainWindowEventChannels`, `window-channels.ts`, `installOwnerEgressPolicy`, `assertFederationEgress`, `evaluateFederationSessionPolicy`, and `resolveEffectivePermissions` in **40 ms**. Run via `pnpm test apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts --maxWorkers=1`. |

---

## 6. Concrete Next-Step Recommendations

1. **Adopt Exhaustive Combinatorial Policy Matrices + Compile-Time IPC/Channel Scope Tables (Immediate, Zero Dependencies):**
   - Replace small-domain `fast-check` sampling (like `owner-egress-policy.property.test.ts`'s 5-method subset) with deterministic exhaustive matrices covering 100% of enum/method/envelope/role combinations.
   - Introduce an exhaustive compile-time classification table for all desktop IPC & push channels (`"local_only" | "viewer_scoped" | "shared"`) enforced centrally at registration/broadcast time so `#5037`/`#5070`-style viewer leaks become compile-time errors.
   - Apply the same exhaustive-matrix pattern to Antigravity sandbox/Git/approval scoping (`#5039`, `#4981`, `#4854`) and Factory linked-thread read scoping (`#5109`).
2. **Adopt Scoped StrykerJS as an Opt-In / Nightly Boundary-Mapper Audit (Selective, High ROI):**
   - **Cadence:** Run a **nightly GitHub Action** (or opt-in PR label / agent audit command) restricted to a curated list of compact boundary mappers (`federation-event-stream.ts`, `federation-thread-read.ts`, `federation-owner-thread-reads.ts`, `transcript-image-sources.ts`) plus **git-diff line ranges** (`file.ts:start-end`) for changed hunks in `federation-runtime.ts`, `transcript-images.ts`, and `acp-backend-adapter.ts`, backed by a cached `--incremental` baseline.
   - **Guardrails:** Keep `ignoreStatic: true` until `@stryker-mutator/vitest-runner` fixes Vitest 5 static-mutant activation; do **not** install Stryker as a blocking per-PR check; keep it in an isolated tooling workflow or dev-only command so worktree `pnpm install` does not absorb 213 extra packages needlessly.
   - **Immediate Quick Wins From This Spike:** Close the concrete surviving mutants Stryker already exposed in `federation-event-stream.ts` (prototype-pollution blocklist, LRU eviction cap, `threadId` spoofing), `transcript-images.ts` (`typeof record.text === "string"` fallback, `width/height` bounds, `imageGeneration`), `federation-runtime.ts` (`epoch.length > 128`, `navigationContinuous`, `ownerFlushed`, `THREAD_TODO_FEED_ACKNOWLEDGED_METHOD`), and `acp-backend-adapter.ts` (`skills`, `completedReasoning` + `durationMs`, image-part `.filter`).
3. **Do NOT Add `z3-solver` to Workspace Dependencies:**
   - Reserve `z3-solver` (installed ad-hoc in `.local/` like Quint) strictly for design-time verification if PwrAgent later builds a symbolic/custom RBAC deny+inheritance engine or multi-hop delegation solver whose rule space exceeds finite enumeration.

---

## 7. Operational Rollout & Mutant-Kill Verification

Following this evaluation, the recommended workflow was wired into the repository with zero new workspace dependencies:
- **Local diff/line-scoped runner:** [`scripts/run-stryker-scoped.mjs`](../../scripts/run-stryker-scoped.mjs) (`pnpm audit:mutation`), with unit tests in [`scripts/__tests__/run-stryker-scoped.test.mjs`](../../scripts/__tests__/run-stryker-scoped.test.mjs). Auto-bootstraps pinned StrykerJS `10.1.1` into gitignored `.local/stryker-eval/`, supports `--diff <baseRef>` and `--mutate file:start-end`, enforces local CPU checkout concurrency caps, and applies the Vitest 5 / macOS symlink workarounds.
- **In-repo agent skill:** [`.agents/skills/boundary-mutation-policy-audit/SKILL.md`](../../.agents/skills/boundary-mutation-policy-audit/SKILL.md) (linked from [`AGENTS.md`](../../AGENTS.md)).
- **Always-on exhaustive policy matrix:** [`apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts`](../../apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts) (3,200+ finite policy checks in ~36 ms).
- **Mutant-kill verification via `pnpm audit:mutation --no-incremental`:**
  - `federation-event-stream.ts` (`L60–71, 155–183, 206–255`): **74.09% / 75.66% covered** in 42s — killed `pickFederatedAgentEventFields` (`undefined`/empty stripping: 0 survivors), 1-segment `__proto__`/`prototype`/`constructor` guards, array-patch bounds, LRU `maxEntries`/`maxBytes` eviction, plan+accounting mutual exclusion, and decoded `threadId` spoofing.
  - `transcript-images.ts` (`L516–571, 778–835`): jumped from **49.83% / 65.35%** to **80.50% / 83.98% covered** in 19s (NoCoverage dropped 71 → 10) — killed cross-peer `instanceId` spoofing, `shouldMaterializeLiveTranscriptImageEvent`, `codex` `imageGeneration`, and `typeof record.text === "string"` image-only fallback.
  - `acp-backend-adapter.ts` (`L5233–5250, 5296–5322`): **70.77% / 73.02% covered** in 17s — killed dropped `skills`, deleted `completedReasoning` emit & `durationMs`, and unfiltered non-image `item.content` parts.
  - `federation-runtime.ts` (`L8185–8207, 8259–8261, 8295–8301, 8315–8323`): **61.00% / 63.54% covered** in 37s — killed `epoch.length > 128`, `navigationContinuous`, unsequenced `planSplice`/`planRevision`, `notifyRemoteBackendEventListeners` on `thread/todos/feedAcknowledged`, `remoteThreadSummaryCache.invalidate`, and `ownerFlushed`.

