---
name: dst-state-machine-audit
description: >-
  Proactively audit PwrAgent stateful engines and async seams with
  single-process Deterministic Simulation Testing (DST) using fast-check,
  fc.scheduler, virtual clocks, and fault-injecting in-memory transports, plus
  optional design-time Quint modeling for new multi-actor wire protocols. Use
  when auditing high-churn engines (Factory, Turn Queue, provider ingress,
  navigation fencing, Federation), hardening a subsystem before bugs hit, or
  extending the repo's DST coverage.
---

# Proactive DST State-Machine Audit

Read [property, model and oracle testing](../../../docs/property-model-oracle-testing.md) for the CI property budget and [the Quint vs. DST evaluation report](../../../docs/eval-quint-vs-dst/REPORT.md) for the evidence behind these rules. Follow [local CPU checkout](../../../docs/local-cpu-checkout.md) and [verification](../../../docs/development-checks.md#verification).

Use [model-based-bug-hunt](../model-based-bug-hunt/SKILL.md) when reproducing a specific reported bug. Use **this skill** to proactively harden stateful engines and async boundaries before regressions reach production.

## 1. Pick the highest-leverage target engine

If the operator did not name a subsystem, rank recent stateful bug churn from Git history before choosing a target:

```sh
git log -n 150 --oneline --grep='^fix('
```

Prioritize engines with recurring lifecycle, ordering, or stale-read bugs:
- **Factory / PR / Merge Queue / Review readiness** (`factory-policy.ts`, `factory-delivery-loop*`, `managed-review-service.ts`)
- **Turn Queue / Recovery / Archive / Settle / Steer** (`thread-turn-queue.ts`, `turn-recovery-lifecycle.ts`, archive/settle coordinators)
- **Harness Provider Ingress & Session Ordering** (`backend-registry.ts`, `codex-thread-activity.ts`, `acp-backend-adapter.ts`, `acp-client.ts`, `claude-backend.ts`)
- **Navigation Fencing & Federation Protocols** (`federation-runtime.ts`, `navigation-optimistic-overlay.ts`, `useThreadNavigation.ts`)

## 2. Build a single-process DST harness over real TypeScript code

Prefer driving the **real TypeScript classes** in one Node process using [dst-kit.ts](../../../apps/desktop/src/main/__tests__/helpers/dst-kit.ts) rather than rewriting the engine in a separate specification language.

1. **Wrap every async seam under `fc.scheduler`:** Wrap store reads, RPCs, message-context awaits, and notification continuations with `scheduler.schedule(...)`. Never add bespoke boolean flags for known bugs (such as `delayIdleStatusUntilTurn2Started`) when scheduling the real async boundary lets `fc.scheduler` explore arbitrary interleavings automatically.
2. **Inject a deterministic clock:** Use `createSimulatedClock()` from `dst-kit.ts` instead of real timers or wall-clock sleeps. For timer/backoff/recovery state machines, generate both forward advances (`clock.advance`) and backward clock jumps (`clock.jump(-delta)`). Pass `clock.monotonic`, which jumps do not move, to any seam that production feeds from `performance.now()`.
3. **Fault-inject in-memory transports:** For multi-actor engines (e.g., Viewer ↔ Gateway ↔ Owner), route envelopes through `SimulatedEnvelopeQueue` so generated operations deterministically exercise **reordering** (`take(pick)`), **duplication** (`peek(pick)`), **packet loss** (`drop(pick)`), and **link disconnect/reconnect**.
4. **Drain without deadlocking:** Use `drainSchedulerUntil(scheduler, done)` (leaf-step `waitOne` + `setImmediate`) rather than `scheduler.waitFor`.

Living exemplars in this repository:
- Multi-actor transport + fault injection: [federation-event-stream.dst.property.test.ts](../../../apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts)
- Async `await`-seam interleaving + reducer oracle: [codex-status-ingress.dst.property.test.ts](../../../apps/desktop/src/main/__tests__/codex-status-ingress.dst.property.test.ts)

## 3. Assert universal invariants and prove the harness catches bugs

1. **Derive invariants from product promises, not today's code:**
   - Monotonicity & no gaps/duplicates (`seq == prev + 1`, watermarks never regress).
   - Fencing & stale-read dominance (older reads/statuses never overwrite newer lifecycle states or clear active thinking indicators).
   - Cache & subscription truthfulness (never claim live continuity without proven cursor/ack alignment; never leave a finished turn occupied after drain).
   - Mutual exclusion & release (held/archived/settled threads obey admission and release rules).
2. **Prove non-vacuity and bug-catching power:**
   - Run a wide local sweep first: `MBT_RUNS=500 pnpm test <file> --maxWorkers=2` (or `MBT_RUNS=2000` for fast in-memory harnesses).
   - Confirm the harness **actually fails** on a real pre-fix commit (`git show <fix>^:<path>` in a temporary check, restored immediately and verified with `git diff`) or a targeted mutant that disables the invariant's guard.
   - Commit every real counterexample discovered as a named regression test, and keep the DST file's default `dstRunCount(...)` small enough to stay under ~200 ms on Linux and pass `pnpm lint:property-budget`.

## 4. Optional: design-time Quint check for new multi-actor wire protocols

Reach for Quint **only** when designing a **new or substantially redesigned multi-machine wire protocol** (e.g., new Federation routing/handoff/lease epochs) *before* writing TypeScript — not for single-process glue engines.

- Keep `@informalsystems/quint` **out of `package.json` and PR CI**. Install it strictly in gitignored `.local/quint-eval/`:
  ```sh
  mkdir -p .local/quint-eval
  npm --prefix .local/quint-eval install --no-save @informalsystems/quint@0.35.0
  ```
- Write a 150–300 line `.qnt` spec, check witness reachability (`--observation`), run a fast sweep with `--backend rust --n-threads 4 --max-samples 50000`, and optionally run bounded symbolic verification (`quint verify --max-steps 8`). Remove any `_apalache-out/` directory afterward.
- Only use trace validation ([validate-trace.mjs](../../../docs/eval-quint-vs-dst/validate-trace.mjs)) when verifying a frozen wire protocol against exported runtime traces; do not maintain permanent trace-projection bridges for fast-churning application code.
- **Do not** adopt Lean 4 or Coq/Rocq for PwrAgent product verification (poor ROI on moving TypeScript engines; Coq/Rocq is LGPL-2.1-only).

## 5. Verification before committing an audit

Run focused verification with bounded CPU budgets:
1. Wide local DST sweep (`MBT_RUNS=500`) + default-budget Vitest run (`< 200 ms` test time).
2. `pnpm lint:property-budget` (must add zero new violations).
3. `OXLINT_THREADS=4 pnpm lint:oxlint` and `GOMAXPROCS=4 pnpm --filter @pwragent/desktop typecheck`.
4. `pnpm lint:boundaries` before pushing.
5. Report target engine, async seams wrapped, invariants verified, mutation/pre-fix evidence, and any counterexamples or follow-up to-do cards (`add_todo`) for bugs discovered outside the current scope.
