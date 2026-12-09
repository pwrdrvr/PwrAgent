---
name: boundary-mutation-policy-audit
description: >-
  Audit PwrAgent boundary mappers, sanitizers, and access/isolation policies
  using exhaustive TypeScript combinatorial matrices (always-on PR CI), scoped
  StrykerJS mutation testing via `pnpm audit:mutation` (isolated in
  `.local/stryker-eval/`), and optional design-time Z3 SMT proofs (isolated in
  `.local/z3-eval/`). Use when hardening boundary mappers, reviewing security or
  isolation rules (remote viewer broadcasts/IPC, Federation egress/session
  policy, messaging RBAC, path/image sanitizers), or verifying that tests kill
  dropped-field and flipped-branch mutants.
---

# Scoped Mutation Testing & Exhaustive Policy Audit

Read [property, model and oracle testing](../../../docs/property-model-oracle-testing.md) for CI budgets and [the StrykerJS & Z3 evaluation report](../../../docs/eval-stryker-and-z3/REPORT.md) for the empirical findings behind this workflow. Follow [local CPU checkout](../../../docs/local-cpu-checkout.md) before running local mutation sweeps or test suites.

Use [pwragent-parity-audit](../pwragent-parity-audit/SKILL.md) first to convert hand-maintained field allowlists into compile-time `satisfies` policies. Use **this skill** to verify that imperative guards, sanitizers, and policy matrices have zero surviving dropped-field/branch blind spots or leak combinations.

## 1. Choose the right tool for the surface

| Surface | Primary Tool | Runs In |
| --- | --- | --- |
| **Finite policy & isolation rules** (window kinds × viewer target, local-only push/IPC channels, Federation egress/session policy, built-in RBAC matrices, sandbox/approval scoping) | **Exhaustive TypeScript combinatorial matrices** in Vitest + compile-time `as const satisfies Record<..., Policy>` tables | Every PR via `pnpm test` (< 50 ms, zero new deps, zero spec drift) |
| **Imperative boundary mappers, codecs, sanitizers & guards** (`federation-event-stream.ts`, `publishRemoteBackendEvent`, `transcript-images.ts`, `acp-backend-adapter.ts` notification mappers) | **Line/diff-scoped StrykerJS** via `pnpm audit:mutation` (`.local/stryker-eval/`) | On-demand local / agent audit before merge (~50s–2.5m per ~150-line slice; ~17s warm `--incremental`) |
| **Symbolic / unbounded policy engines** (e.g., arbitrary 35-bit custom RBAC role sets with allow+deny rules or multi-hop delegation exceeding $10^5$ states) | **Optional design-time Z3 SMT proof** (`.local/z3-eval/`, `z3-solver`) | Design review / ad-hoc audit only (never a root `devDependency` or PR gate) |

## 2. Lock down finite isolation & policy rules exhaustively (first choice)

Whenever a policy rule operates over finite enums, channel lists, roles, envelope kinds, or flags:
1. **Prefer 100% Cartesian enumeration over `fast-check` sampling.** Do not use `fc.assert` with 100 random draws on a 30-point or 1,200-point finite space when a deterministic nested loop executes **every** combination directly on the real production function in < 50 ms.
2. **Enumerate the real exported tables, not a hand-picked subset.** Iterate `Object.values(FEDERATION_BACKEND_METHODS)`, every member of `FederationProtocolEnvelope["kind"]`, all `WindowKind`s, and `BUILT_IN_ROLES` so newly added methods or kinds are automatically covered.
3. **Pair with compile-time scope tables** so adding a new IPC channel or push event forces an explicit `"local_only" | "viewer_scoped" | "shared"` classification at `pnpm typecheck` time.
4. Living exemplar: [policy-isolation-matrix.test.ts](../../../apps/desktop/src/main/__tests__/policy-isolation-matrix.test.ts).

## 3. Run line/diff-scoped StrykerJS on boundary mappers

Never run StrykerJS unscoped across monoliths (`federation-runtime.ts`, `acp-backend-adapter.ts`, and `transcript-images.ts` total **16,210 mutants**). Always scope to compact files (< 500 LOC) or explicit line ranges / Git diff hunks via `pnpm audit:mutation`:

```sh
# Auto-installs @stryker-mutator/{core,vitest-runner}@10.1.1 into .local/stryker-eval/
# 1. Compact boundary module (auto-selects curated test preset):
pnpm audit:mutation --mutate apps/desktop/src/main/federation/federation-event-stream.ts

# 2. Line-scoped boundary slice inside a large file:
pnpm audit:mutation --mutate apps/desktop/src/main/transcript-images.ts:516-571,apps/desktop/src/main/transcript-images.ts:778-863

# 3. Git diff hunks on a feature branch:
pnpm audit:mutation --diff origin/main --testFiles apps/desktop/src/main/__tests__/foo.test.ts
```

### Operational rules for StrykerJS on PwrAgent
- **Keep Stryker out of `package.json` and `pnpm-lock.yaml`.** `scripts/run-stryker-scoped.mjs` installs and caches it in gitignored `.local/stryker-eval/` (213 packages, 97 MB, Apache-2.0; contains non-shipped `CC-BY-4.0` transitive `caniuse-lite`).
- **Vitest 5 static-mutant caveat:** `run-stryker-scoped.mjs` sets `ignoreStatic: true` because Stryker `10.1.1` + Vitest `5.1.1` does not activate module-load-time static mutants. Validate top-level policy tables with compile-time `satisfies` and explicit runtime tests rather than relying on Stryker static mutants.
- **Triage survivors deliberately (~25–35% are equivalent noise):**
  - **Fix immediately:** security guards (`__proto__` blocklists, cross-peer `instanceId` checks, `threadId` spoofing, epoch/byte caps), dropped output fields (`skills`, `durationMs`, `rendererImageParts`, `navigationContinuous`), unfiltered array/part types, and `NoCoverage` error/eviction branches.
  - **Ignore equivalent noise:** synthetic internal labels never surfaced to callers, optional-chaining on guaranteed-present arrays, and debug telemetry tags.
- **Re-run after adding tests** (`--incremental` re-tests only affected mutants) and confirm the targeted survivors transition from `Survived` / `NoCoverage` to `Killed`.

## 4. Optional design-time Z3 SMT check (symbolic policies only)

Reach for Z3 **only** when verifying symbolic properties over spaces too large to enumerate (e.g., arbitrary custom RBAC bitmasks, allow/deny precedence, or multi-hop delegation). Keep `z3-solver` **out of `package.json`** (37 MB `z3-built.wasm` per worktree):

```sh
mkdir -p .local/z3-eval
npm --prefix .local/z3-eval install --no-save z3-solver@5.4.1
node docs/eval-stryker-and-z3/z3-policy-proofs.mjs
```

Always check the selected version's publish date against `pnpm-workspace.yaml`'s 7-day `minimumReleaseAge` before pinning, and always pair any Z3 proof with a real-code TypeScript test so spec-vs-code drift cannot hide leaks.

## 5. Verification before committing an audit

1. Run targeted Vitest suites (`--maxWorkers=4`) and confirm new exhaustive matrix / mutant-killing tests stay fast (< 200 ms per file).
2. Re-run `pnpm audit:mutation` on the audited line ranges to prove the targeted surviving mutants are now killed.
3. Run `OXLINT_THREADS=4 pnpm lint:oxlint`, `OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed`, `GOMAXPROCS=4 pnpm typecheck`, `pnpm lint:property-budget`, `pnpm lint:boundaries`, and `pnpm licenses:check`.
