import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
  resolveThreadDependencyMarkDoneIndex,
  type ThreadDependency,
  type ThreadDependencyCondition,
  type ThreadDependencyEvidence,
} from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import {
  manageRemoteThreadDependencies,
  readFederationThreadDependenciesRequest,
  type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  SimulatedEnvelopeQueue,
} from "./helpers/dst-kit";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Single-process DST and scaling audit for multi-condition `mark_done` and
 * `hold` selection:
 *
 * 1. Multi-writer CAS contention: two coordinators sharing one store interleave
 *    `mark_done`, `hold`, and prerequisite writes via `fc.scheduler`; valid
 *    completions on independent conditions must survive a single lost CAS,
 *    never overwrite a sibling's evidence, never misattribute, and never wake
 *    prematurely.
 * 2. Fault-injecting federation transport (`SimulatedEnvelopeQueue` +
 *    `fc.scheduler` + `createSimulatedClock` with forward and backward jumps):
 *    reordered, duplicated, and late remote `list`/`mark_done`/`hold` calls
 *    across multiple peers must never send unindexed mutation RPCs when a wait
 *    is already inactive/ended, never wake prematurely, and maintain exact
 *    local/remote identity parity.
 * 3. Deterministic scaling probes (`n`, `2n`, `4n`):
 *    - `resolveThreadDependencyMarkDoneIndex` stays O(C) in `JSON.stringify`
 *      work across 4, 8, and 16 conditions.
 *    - A wave of N remote children omitting `conditionIndex` stays strictly
 *      O(N) in RPC count (<= 2N), and malformed or ended remote calls send 0
 *      mutation RPCs.
 */

const CONSUMER = { backend: "codex" as const, threadId: "orchestrator" };
const OWNER_TARGET: FederationRemoteTarget = { scope: "remote", instanceId: "owner-a" };
const CAPABILITIES: FederationCapability[] = [
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
  "turn_control",
];

function evidenceAt(item: ThreadDependency, index: number): ThreadDependencyEvidence | undefined {
  const condition = item.conditions[index];
  if (!condition) return undefined;
  const key = JSON.stringify(condition);
  return item.evidence.find((entry) => JSON.stringify(entry.condition) === key);
}

describe("mark_done and hold DST + scaling audit", () => {
  // Named counterexample: two coordinators sharing one store (e.g. desktop +
  // headless/concurrent writer) mark two different children done while the
  // second writer loses a CAS to the first. Pre-fix `markDone` had no CAS
  // retry loop and dropped the second child's report.
  it("recovers from a lost CAS when an independent sibling condition is mutated concurrently", async () => {
    const store = new MemoryThreadDependencyStore();
    let clock = 10_000;
    const submit = vi.fn(async () => ({ status: "started" as const, turnId: "wake-1" }));
    const makeCoordinator = (customStore: MemoryThreadDependencyStore) => new ThreadDependencyCoordinator({
      store: customStore,
      now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit,
      changed: async () => {},
    });

    const writerA = makeCoordinator(store);
    const { dependencies: [wait] } = await writerA.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Collect both child reports.",
      conditions: [
        { backend: "codex", threadId: "child-0", when: "marked_done" },
        { backend: "claude", threadId: "child-1", when: "marked_done" },
      ],
    }, undefined, "agent:codex:orchestrator");

    // Simulate a competing process committing child-0's report between
    // writerB's initial read and its first store.replace CAS.
    let injectedConflict = false;
    const racingStore = Object.create(store) as MemoryThreadDependencyStore;
    racingStore.replace = (previous, next) => {
      if (!injectedConflict) {
        injectedConflict = true;
        const fresh = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
        const c0 = fresh.conditions[0]!;
        const c0Evidence: ThreadDependencyEvidence = {
          condition: c0,
          state: "satisfied",
          reason: "child-0 concurrent report",
          observedAt: ++clock,
          markedDoneBy: "agent:codex:child-0",
        };
        store.replace(fresh, {
          ...fresh,
          evidence: [c0Evidence],
          updatedAt: ++clock,
        });
      }
      return store.replace(previous, next);
    };

    const writerB = makeCoordinator(racingStore);
    await writerB.manage({
      action: "mark_done",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "child-1 report",
    }, undefined, "agent:claude:child-1");

    const finalWait = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
    expect(finalWait.status).toBe("delivered");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(evidenceAt(finalWait, 0)).toMatchObject({
      state: "satisfied",
      reason: "child-0 concurrent report",
      markedDoneBy: "agent:codex:child-0",
    });
    expect(evidenceAt(finalWait, 1)).toMatchObject({
      state: "satisfied",
      reason: "child-1 report",
      markedDoneBy: "agent:claude:child-1",
    });
  });

  // Named counterexample: a competing writer marks the SAME child's condition
  // done between read and CAS; retrying must refuse rather than spilling onto
  // another open child.
  it("refuses without mutating a sibling when a lost CAS was caused by the same child already completing", async () => {
    const store = new MemoryThreadDependencyStore();
    let clock = 20_000;
    const submit = vi.fn(async () => ({ status: "started" as const, turnId: "wake-1" }));
    const base = new ThreadDependencyCoordinator({
      store,
      now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit,
      changed: async () => {},
    });
    const { dependencies: [wait] } = await base.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Collect both reports.",
      conditions: [
        { backend: "codex", threadId: "child-0", when: "marked_done" },
        { backend: "claude", threadId: "child-1", when: "marked_done" },
      ],
    }, undefined, "agent:codex:orchestrator");

    let injected = false;
    const racingStore = Object.create(store) as MemoryThreadDependencyStore;
    racingStore.replace = (previous, next) => {
      if (!injected) {
        injected = true;
        const fresh = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
        const c1 = fresh.conditions[1]!;
        store.replace(fresh, {
          ...fresh,
          evidence: [{
            condition: c1,
            state: "satisfied",
            reason: "child-1 first report",
            observedAt: ++clock,
            markedDoneBy: "agent:claude:child-1",
          }],
          updatedAt: ++clock,
        });
      }
      return store.replace(previous, next);
    };

    const racer = new ThreadDependencyCoordinator({
      store: racingStore,
      now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit,
      changed: async () => {},
    });

    await expect(racer.manage({
      action: "mark_done",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "child-1 duplicate report",
    }, undefined, "agent:claude:child-1")).rejects.toThrow(/already marked done/i);

    const current = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
    expect(current.status).toBe("waiting");
    expect(submit).not.toHaveBeenCalled();
    expect(evidenceAt(current, 0)?.state ?? "waiting").toBe("waiting");
    expect(evidenceAt(current, 1)).toMatchObject({
      state: "satisfied",
      reason: "child-1 first report",
    });
  });

  // Named counterexample: a remote agent calls mark_done/hold omitting
  // conditionIndex after the wait is already ended (or with an invalid hold
  // note). It must fail closed with ZERO mutation RPCs sent to the owner.
  it("sends zero remote mutation RPCs when a wait is inactive or hold arguments are invalid", async () => {
    const store = new MemoryThreadDependencyStore();
    let clock = 30_000;
    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: () => ++clock,
      readThread: async () => ({ turns: [], prs: [] }),
      submit: async () => ({ status: "started", turnId: "wake-1" }),
      changed: async () => {},
    });
    const { dependencies: [wait] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "All done.",
      conditions: [
        { backend: "codex", threadId: "child-0", when: "marked_done", target: { scope: "remote", instanceId: "mac-b" } },
        { backend: "claude", threadId: "child-1", when: "marked_done", target: { scope: "remote", instanceId: "mac-b" } },
      ],
    }, undefined, "agent:codex:orchestrator");

    const listCalls: unknown[] = [];
    const mutationCalls: unknown[] = [];
    const runtime: ThreadDependenciesFederationRuntime = {
      connectedPeerTargets: () => [{ target: OWNER_TARGET, capabilities: CAPABILITIES }],
      remoteTargetSupportsCapability: (_target, cap) => CAPABILITIES.includes(cap),
      remoteBackend: () => ({
        manageThreadDependencies: async (raw) => {
          const owned = readFederationThreadDependenciesRequest(raw)!;
          if (owned.action === "list") listCalls.push(owned);
          else mutationCalls.push(owned);
          return await coordinator.manage(
            owned as Parameters<ThreadDependencyCoordinator["manage"]>[0],
            undefined,
            "peer:mac-b",
          );
        },
      }),
    };

    // Malformed remote hold fails before even issuing a list RPC.
    await expect(manageRemoteThreadDependencies({
      action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "   ",
    }, OWNER_TARGET, "mac-b", runtime, {}, "agent:claude:child-1")).rejects.toThrow(/note is required/i);
    expect(listCalls).toHaveLength(0);
    expect(mutationCalls).toHaveLength(0);

    // Cancel the wait, then issue remote mark_done and hold omitting conditionIndex:
    // list sees the wait is inactive and refuses without sending any mutation RPC.
    await coordinator.manage({ action: "cancel", ...CONSUMER, dependencyId: wait!.id }, undefined, "operator");
    await expect(manageRemoteThreadDependencies({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "late report",
    }, OWNER_TARGET, "mac-b", runtime, {}, "agent:claude:child-1")).rejects.toThrow(/no longer active/i);
    await expect(manageRemoteThreadDependencies({
      action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "late hold",
    }, OWNER_TARGET, "mac-b", runtime, {}, "agent:claude:child-1")).rejects.toThrow(/no longer active/i);
    expect(mutationCalls).toHaveLength(0);
  });

  // DST: Fault-injecting federation transport + fc.scheduler + virtual clock
  // (with backward clock jumps) driving concurrent local & remote mark_done
  // and hold operations, including reordering, duplication, and cancellation.
  it("preserves attribution and wake invariants under reordered/duplicated federation RPCs and clock jumps", async () => {
    type WorkerDef = {
      machine: "local" | "mac-b" | "win-c";
      backend: AppServerBackendKind;
      threadId: string;
    };
    const workers: readonly WorkerDef[] = [
      { machine: "local", backend: "codex", threadId: "shared" },
      { machine: "mac-b", backend: "codex", threadId: "shared" },
      { machine: "mac-b", backend: "claude", threadId: "shared" },
      { machine: "win-c", backend: "claude", threadId: "shared" },
    ];

    type ActionOp =
      | { kind: "mark_done"; workerIdx: number; duplicate: boolean }
      | { kind: "hold"; workerIdx: number; blockedOnOperator: boolean }
      | { kind: "clockJump"; deltaMs: number }
      | { kind: "cancel" };

    const opArb: fc.Arbitrary<ActionOp> = fc.oneof(
      { weight: 5, arbitrary: fc.record({
        kind: fc.constant("mark_done" as const),
        workerIdx: fc.integer({ min: 0, max: workers.length - 1 }),
        duplicate: fc.boolean(),
      }) },
      { weight: 4, arbitrary: fc.record({
        kind: fc.constant("hold" as const),
        workerIdx: fc.integer({ min: 0, max: workers.length - 1 }),
        blockedOnOperator: fc.boolean(),
      }) },
      { weight: 2, arbitrary: fc.record({
        kind: fc.constant("clockJump" as const),
        deltaMs: fc.integer({ min: -10_000, max: 10_000 }),
      }) },
      { weight: 1, arbitrary: fc.constant({ kind: "cancel" as const }) },
    );

    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      fc.constantFrom("all" as const, "any" as const),
      fc.array(opArb, { minLength: 3, maxLength: 14, size: "max" }),
      fc.array(fc.nat(15), { minLength: 4, maxLength: 20 }),
      async (scheduler, mode, ops, transportPicks) => {
        const simClock = createSimulatedClock(1_700_000_000_000);
        try {
          const store = new MemoryThreadDependencyStore();
          let wakes = 0;
          const submit = vi.fn(async () => {
            wakes += 1;
            return { status: "started" as const, turnId: `wake-${wakes}` };
          });
          let armed = false;
          const scheduledSubmit = scheduler.scheduleFunction(submit);
          const scheduledChanged = scheduler.scheduleFunction(async () => {});
          const coordinator = new ThreadDependencyCoordinator({
            store,
            now: () => simClock.now(),
            readThread: async () => ({ turns: [], prs: [] }),
            submit: () => armed ? scheduledSubmit() : submit(),
            changed: async () => { if (armed) await scheduledChanged(); },
          });

          const { dependencies: [created] } = await coordinator.manage({
            action: "create",
            ...CONSUMER,
            mode,
            continuation: "Multi-machine DST barrier.",
            conditions: workers.map((w): ThreadDependencyCondition => ({
              backend: w.backend,
              threadId: w.threadId,
              when: "marked_done",
              ...(w.machine !== "local" ? { target: { scope: "remote", instanceId: w.machine } } : {}),
            })),
          }, undefined, "agent:codex:orchestrator");
          armed = true;

          type Envelope = {
            peer: "mac-b" | "win-c";
            raw: unknown;
            resolve: (value: Awaited<ReturnType<ThreadDependencyCoordinator["manage"]>>) => void;
            reject: (error: unknown) => void;
          };
          const wire = new SimulatedEnvelopeQueue<Envelope>();
          const unindexedMutationsAfterEnd: unknown[] = [];

          const makeRuntime = (peer: "mac-b" | "win-c"): ThreadDependenciesFederationRuntime => ({
            connectedPeerTargets: () => [{ target: OWNER_TARGET, capabilities: CAPABILITIES }],
            remoteTargetSupportsCapability: (_target, cap) => CAPABILITIES.includes(cap),
            remoteBackend: () => ({
              manageThreadDependencies: (raw) => new Promise((resolve, reject) => {
                wire.enqueue({ peer, raw, resolve, reject });
              }),
            }),
          });
          const runtimes = { "mac-b": makeRuntime("mac-b"), "win-c": makeRuntime("win-c") };

          const attemptedMarkDone = new Set<number>();
          const attemptedHold = new Set<number>();
          let cancelled = false;
          let inflight = 0;

          const deliverOneEnvelope = (pick: number) => {
            const env = wire.take(pick);
            if (!env) return;
            inflight += 1;
            void (async () => {
              try {
                const owned = readFederationThreadDependenciesRequest(env.raw)!;
                const before = store.get(CONSUMER.backend, CONSUMER.threadId, created!.id);
                if (owned.action !== "list" && owned.conditionIndex === undefined
                  && (!before || (before.status !== "waiting" && before.status !== "ready"))) {
                  unindexedMutationsAfterEnd.push(owned);
                }
                const result = await coordinator.manage(
                  owned as Parameters<ThreadDependencyCoordinator["manage"]>[0],
                  undefined,
                  `peer:${env.peer}`,
                );
                env.resolve(result);
              } catch (error) {
                env.reject(error);
              } finally {
                inflight -= 1;
              }
            })();
          };

          const launch = (promise: Promise<unknown>) => {
            inflight += 1;
            void promise.catch(() => undefined).finally(() => { inflight -= 1; });
          };

          let pickCursor = 0;
          for (const [step, op] of ops.entries()) {
            if (op.kind === "clockJump") {
              simClock.jump(op.deltaMs);
            } else if (op.kind === "cancel") {
              if (!cancelled) {
                cancelled = true;
                launch(coordinator.manage({ action: "cancel", ...CONSUMER, dependencyId: created!.id }, undefined, "operator"));
              }
            } else {
              const worker = workers[op.workerIdx]!;
              const actor = `agent:${worker.backend}:${worker.threadId}`;
              const note = `${op.kind}:${op.workerIdx}:${step}`;
              if (op.kind === "mark_done") attemptedMarkDone.add(op.workerIdx);
              else attemptedHold.add(op.workerIdx);

              const sendOnce = () => {
                const req = op.kind === "mark_done"
                  ? { action: "mark_done" as const, ...CONSUMER, dependencyId: created!.id, note }
                  : {
                    action: "hold" as const, ...CONSUMER, dependencyId: created!.id, note,
                    ...(op.blockedOnOperator ? { blockedOn: "operator" as const } : {}),
                  };
                if (worker.machine === "local") {
                  launch(coordinator.manage(req, undefined, actor));
                } else {
                  launch(manageRemoteThreadDependencies(req, OWNER_TARGET, worker.machine, runtimes[worker.machine], {}, actor));
                }
              };
              sendOnce();
              if (op.kind === "mark_done" && op.duplicate) sendOnce();
            }

            // Interleave transport delivery with scheduler steps.
            const pick = transportPicks[pickCursor++ % transportPicks.length]!;
            deliverOneEnvelope(pick);
            if (scheduler.count() > 0) await scheduler.waitOne();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }

          // Drain all remaining queued envelopes and scheduled coordinator tasks.
          let guard = 0;
          while ((wire.size > 0 || inflight > 0 || scheduler.count() > 0) && guard++ < 400) {
            if (wire.size > 0) {
              const pick = transportPicks[pickCursor++ % transportPicks.length]!;
              deliverOneEnvelope(pick);
            }
            if (scheduler.count() > 0) {
              await scheduler.waitOne();
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          await drainSchedulerUntil(scheduler, () => wire.size === 0 && inflight === 0);

          const finalWait = store.get(CONSUMER.backend, CONSUMER.threadId, created!.id)!;
          // 1. Never send an unindexed remote mutation to an already ended wait.
          expect(unindexedMutationsAfterEnd).toEqual([]);
          // 2. Every satisfied condition must have been marked by its own worker, with its own note prefix.
          let satisfiedCount = 0;
          for (const [idx, worker] of workers.entries()) {
            const ev = evidenceAt(finalWait, idx);
            if (ev?.state === "satisfied") {
              satisfiedCount += 1;
              expect(attemptedMarkDone.has(idx), `condition ${idx} satisfied without its worker marking done`).toBe(true);
              expect(ev.reason.startsWith(`mark_done:${idx}:`), `condition ${idx} wrong attribution: ${ev.reason}`).toBe(true);
              expect(ev.markedDoneBy).toBe(worker.machine === "local" ? `agent:${worker.backend}:${worker.threadId}` : `peer:${worker.machine}`);
              expect(ev.hold).toBeUndefined();
            } else if (ev?.hold) {
              expect(attemptedHold.has(idx), `condition ${idx} held without its worker holding`).toBe(true);
              expect(ev.hold.note.startsWith(`hold:${idx}:`), `condition ${idx} wrong hold attribution: ${ev.hold.note}`).toBe(true);
              expect(ev.hold.heldBy).toBe(worker.machine === "local" ? `agent:${worker.backend}:${worker.threadId}` : `peer:${worker.machine}`);
            }
          }
          // 3. No premature wake: mode "all" wakes iff all 4 conditions satisfied;
          //    mode "any" wakes iff >= 1 condition satisfied.
          expect(wakes).toBeLessThanOrEqual(1);
          if (wakes === 1) {
            expect(finalWait.status).toBe("delivered");
            if (mode === "all") expect(satisfiedCount).toBe(workers.length);
            else expect(satisfiedCount).toBeGreaterThanOrEqual(1);
          } else if (!cancelled && finalWait.status === "waiting") {
            if (mode === "all") expect(satisfiedCount).toBeLessThan(workers.length);
            else expect(satisfiedCount).toBe(0);
          }
        } finally {
          simClock.restore();
        }
      },
    ), { numRuns: dstRunCount(20) });
  });

  // Scaling probe 1 (n, 2n, 4n): pure selection work stays strictly linear in C.
  it("scales linearly in JSON.stringify work across 4, 8, and 16 conditions", () => {
    for (const count of [4, 8, 16]) {
      const conditions: ThreadDependencyCondition[] = Array.from({ length: count }, (_, idx) => ({
        backend: idx % 2 === 0 ? "codex" : "claude",
        threadId: `worker-${idx}`,
        when: "marked_done",
      }));
      const dependency: Pick<ThreadDependency, "conditions" | "evidence"> = {
        conditions,
        evidence: conditions.slice(0, count - 1).map((condition, idx) => ({
          condition,
          state: idx < count / 2 ? "satisfied" as const : "waiting" as const,
          reason: idx < count / 2 ? "Done" : "Waiting",
          observedAt: 1,
        })),
      };
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        const result = resolveThreadDependencyMarkDoneIndex(dependency, undefined, {
          action: "mark_done",
          actor: `agent:${conditions[count - 1]!.backend}:worker-${count - 1}`,
        });
        expect(result).toEqual({ ok: true, index: count - 1 });
        // Linear bound: <= evidence.length + conditions.length (at most 2*count).
        expect(stringify.mock.calls.length).toBeLessThanOrEqual(2 * count);
      } finally {
        stringify.mockRestore();
      }
    }
  });

  // Scaling probe 2 (n, 2n, 4n): wave of N remote children omitting conditionIndex
  // scales strictly linearly (2N RPCs for omitted index, 1N for explicit index).
  it("keeps remote wave RPCs strictly O(N) across 4, 8, and 16 remote prerequisites", async () => {
    for (const count of [4, 8, 16]) {
      const store = new MemoryThreadDependencyStore();
      let clock = 1_000;
      const submit = vi.fn(async () => ({ status: "started" as const, turnId: "wake" }));
      const coordinator = new ThreadDependencyCoordinator({
        store,
        now: () => ++clock,
        readThread: async () => ({ turns: [], prs: [] }),
        submit,
        changed: async () => {},
      });
      const conditions: ThreadDependencyCondition[] = Array.from({ length: count }, (_, idx) => ({
        backend: idx % 2 === 0 ? "codex" : "claude",
        threadId: `remote-child-${idx}`,
        when: "marked_done",
        target: { scope: "remote", instanceId: "mac-b" },
      }));
      const { dependencies: [wait] } = await coordinator.manage({
        action: "create",
        ...CONSUMER,
        mode: "all",
        continuation: `Wave of ${count}.`,
        conditions,
      }, undefined, "agent:codex:orchestrator");

      let rpcCount = 0;
      const runtime: ThreadDependenciesFederationRuntime = {
        connectedPeerTargets: () => [{ target: OWNER_TARGET, capabilities: CAPABILITIES }],
        remoteTargetSupportsCapability: (_target, cap) => CAPABILITIES.includes(cap),
        remoteBackend: () => ({
          manageThreadDependencies: async (raw) => {
            rpcCount += 1;
            const owned = readFederationThreadDependenciesRequest(raw)!;
            return await coordinator.manage(
              owned as Parameters<ThreadDependencyCoordinator["manage"]>[0],
              undefined,
              "peer:mac-b",
            );
          },
        }),
      };

      // Complete in reverse order (worst-case for naive index-0 selection).
      for (let idx = count - 1; idx >= 0; idx--) {
        const cond = conditions[idx]!;
        await manageRemoteThreadDependencies({
          action: "mark_done",
          ...CONSUMER,
          dependencyId: wait!.id,
          note: `Done ${idx}`,
        }, OWNER_TARGET, "mac-b", runtime, {}, `agent:${cond.backend}:${cond.threadId}`);
      }
      // Strictly linear: exactly 1 list + 1 mark_done per omitted-index child.
      expect(rpcCount).toBe(2 * count);
      expect(submit).toHaveBeenCalledTimes(1);
      const finalWait = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
      expect(finalWait.status).toBe("delivered");
      for (let idx = 0; idx < count; idx++) {
        expect(evidenceAt(finalWait, idx)?.reason).toBe(`Done ${idx}`);
      }
    }
  });
});
