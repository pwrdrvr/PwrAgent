import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CompactionRecoveryProtection,
  ThreadDependency,
  ThreadDependencyCiRunObservation,
  ThreadDependencyMergeBuildObservation,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  ThreadDependencyCoordinator,
  type DependencyThreadSnapshot,
} from "../app-server/thread-dependency-coordinator";
import type { ThreadDependencyStorage } from "../storage/desktop-runtime-storage";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  return {
    now: (): number => currentMs,
    advance(deltaMs: number): number {
      currentMs += deltaMs;
      return currentMs;
    },
    jump(deltaMs: number): number {
      currentMs += deltaMs;
      return currentMs;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class MemoryThreadDependencyStore implements ThreadDependencyStorage {
  readonly rows = new Map<string, ThreadDependency>();
  readonly archivedThreads = new Set<string>();
  readonly lockedThreads = new Set<string>();

  private threadKey(backend: string, threadId: string): string {
    return `${backend}:${threadId}`;
  }

  active(): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => item.status === "waiting" || item.status === "ready" || item.status === "dispatching")
      .map(clone);
  }

  hasUncertainDelivery(backend: string, threadId: string): boolean {
    return [...this.rows.values()].some(
      (item) => item.backend === backend && item.threadId === threadId && item.status === "dispatching" && Boolean(item.error),
    );
  }

  activeMergeHolds(): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => (item.status === "waiting" || item.status === "ready") && item.holdMerge === true)
      .map(clone);
  }

  list(backend: string, threadId: string): ThreadDependency[] {
    return [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone);
  }

  listWithCondition(
    backend: string,
    threadId: string,
    when: ThreadDependency["conditions"][number]["when"],
  ): ThreadDependency[] {
    return [...this.rows.values()]
      .filter(
        (item) =>
          item.backend === backend
          && item.threadId === threadId
          && item.conditions.some((condition) => condition.when === when),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone);
  }

  listPendingWakes(backend: string, threadId: string, endedLimit: number): ThreadDependency[] {
    const active = [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId && (item.status === "waiting" || item.status === "ready"))
      .sort((a, b) => a.createdAt - b.createdAt);
    if (endedLimit === 0) return active.map(clone);
    const ended = [...this.rows.values()]
      .filter((item) => item.backend === backend && item.threadId === threadId && (item.status === "delivered" || item.status === "cancelled" || item.status === "dismissed"))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, endedLimit);
    return [...active, ...ended].map(clone);
  }

  dependents(backend: string, threadId: string): ThreadDependency[] {
    return this.active().filter((item) =>
      item.conditions.some((condition) => condition.backend === backend && condition.threadId === threadId),
    );
  }

  get(backend: string, threadId: string, id: string): ThreadDependency | undefined {
    const row = this.rows.get(id);
    if (!row || row.backend !== backend || row.threadId !== threadId) return undefined;
    return clone(row);
  }

  hasDeliveryReceipt(): boolean {
    return false;
  }

  compactionRecoveryProtection(): CompactionRecoveryProtection {
    return {
      attemptsInWindow: 0,
    };
  }

  isCompactionRecoveryReserved(): boolean {
    return true;
  }

  admitCompactionRecovery(): boolean {
    return true;
  }

  claimCompactionRecovery(previous: ThreadDependency, claim: ThreadDependency): "claimed" | "lost" | "cooldown" | "suspended" {
    return this.replace(previous, claim) ? "claimed" : "lost";
  }

  rearmCompactionRecovery(): void {}

  register(candidate: ThreadDependency): ThreadDependency {
    return this.registerReplacing(candidate, () => false).dependency;
  }

  registerReplacing(
    candidate: ThreadDependency,
    supersedes: (existing: ThreadDependency) => boolean,
  ): { dependency: ThreadDependency; superseded: ThreadDependency[] } {
    const superseded: ThreadDependency[] = [];
    for (const existing of [...this.rows.values()]) {
      if (existing.status !== "waiting" && existing.status !== "ready") continue;
      if (supersedes(existing)) {
        const cancelled: ThreadDependency = { ...existing, status: "cancelled", updatedAt: candidate.createdAt };
        this.rows.set(existing.id, cancelled);
        superseded.push(clone(cancelled));
      }
    }
    this.rows.set(candidate.id, clone(candidate));
    return { dependency: clone(candidate), superseded };
  }

  isConsumerArchived(target: Pick<ThreadDependency, "backend" | "threadId">): boolean {
    return this.archivedThreads.has(this.threadKey(target.backend, target.threadId));
  }

  isConsumerLocked(target: Pick<ThreadDependency, "backend" | "threadId">): boolean {
    return this.lockedThreads.has(this.threadKey(target.backend, target.threadId));
  }

  retireForArchivedThread(target: Pick<ThreadDependency, "backend" | "threadId">, now: number): ThreadDependency[] {
    const retired: ThreadDependency[] = [];
    for (const row of [...this.rows.values()]) {
      if (
        row.backend === target.backend
        && row.threadId === target.threadId
        && (row.status === "waiting" || row.status === "ready" || row.status === "dispatching")
      ) {
        const next: ThreadDependency = { ...row, status: "cancelled", updatedAt: now };
        this.rows.set(row.id, next);
        retired.push(clone(next));
      }
    }
    return retired;
  }

  transaction<T>(fn: () => T): T {
    return fn();
  }

  replace(previous: ThreadDependency, next: ThreadDependency): boolean {
    const current = this.rows.get(previous.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(previous)) return false;
    this.rows.set(previous.id, clone(next));
    return true;
  }

  cancel(backend: string, threadId: string, id: string, now: number): ThreadDependency {
    const item = this.get(backend, threadId, id);
    if (!item) throw new Error("Dependency not found for this thread.");
    if (item.status === "cancelled") return item;
    if (item.status === "dispatching" || item.status === "delivered") {
      throw new Error("The continuation has already been admitted and cannot be cancelled here.");
    }
    const next: ThreadDependency = { ...item, status: "cancelled", updatedAt: now };
    this.rows.set(id, next);
    return clone(next);
  }

  dismiss(backend: string, threadId: string, id: string, now: number): ThreadDependency {
    return this.dismissMany(backend, threadId, [id], now)[0]!;
  }

  dismissMany(backend: string, threadId: string, ids: readonly string[], now: number): ThreadDependency[] {
    return ids.map((id) => {
      const item = this.get(backend, threadId, id);
      if (!item || item.status !== "dispatching" || !item.error) {
        throw new Error("Only an uncertain delivery can be dismissed after review.");
      }
      const next: ThreadDependency = { ...item, status: "dismissed", updatedAt: now };
      this.rows.set(id, next);
      return clone(next);
    });
  }
}

function makePr(url: string, overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github",
    org: "pwrdrvr",
    repo: "PwrAgent",
    url,
    number: 42,
    title: "PR #42",
    state: "pending",
    lifecycleState: "open",
    checkState: "pending",
    headSha: "sha-1",
    ...overrides,
  };
}

type DstOp =
  | { kind: "createTurnWait"; turnId: "p-turn-1" | "p-turn-2" }
  | { kind: "completeTurn"; turnId: "p-turn-1" | "p-turn-2" }
  | { kind: "armMergeBuild" }
  | { kind: "setSubmitMode"; mode: "started" | "queued" | "busy" }
  | { kind: "deliveryProgress"; status: "started" | "cancelled" }
  | { kind: "reconcile" }
  | { kind: "clockJump"; deltaMs: number }
  | { kind: "consumerAvailable" }
  | { kind: "archiveConsumer" };

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("createTurnWait" as const),
    turnId: fc.constantFrom("p-turn-1" as const, "p-turn-2" as const),
  }),
  fc.record({
    kind: fc.constant("completeTurn" as const),
    turnId: fc.constantFrom("p-turn-1" as const, "p-turn-2" as const),
  }),
  fc.constant({ kind: "armMergeBuild" as const }),
  fc.record({
    kind: fc.constant("setSubmitMode" as const),
    mode: fc.constantFrom("started" as const, "queued" as const, "busy" as const),
  }),
  fc.record({
    kind: fc.constant("deliveryProgress" as const),
    status: fc.constantFrom("started" as const, "cancelled" as const),
  }),
  fc.constant({ kind: "reconcile" as const }),
  fc.record({
    kind: fc.constant("clockJump" as const),
    deltaMs: fc.constantFrom(5_000, 125_000, -3_600_000),
  }),
  fc.constant({ kind: "consumerAvailable" as const }),
  fc.constant({ kind: "archiveConsumer" as const }),
);

describe("ThreadDependencyCoordinator DST", () => {
  it("preserves single merge-build arming, at-most-once delivery, and busy-latch recovery under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 4, maxLength: 14 }),
        async (scheduler, ops) => {
          const clock = createVirtualClock();
          const store = new MemoryThreadDependencyStore();
          const consumer: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "consumer" };
          const prereq: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "prereq" };
          const prUrl = "https://github.com/pwrdrvr/PwrAgent/pull/42";
          const turns = new Map<string, AppServerThreadTurnMetadata>([
            ["p-turn-1", { id: "p-turn-1", status: "in_progress" }],
            ["p-turn-2", { id: "p-turn-2", status: "in_progress" }],
          ]);
          let submitMode: "started" | "queued" | "busy" = "started";
          let consumerIdle = true;
          const submittedById = new Map<string, number>();
          const armedResults: string[] = [];

          const coordinator = new ThreadDependencyCoordinator({
            store,
            now: clock.now,
            readThread: async (condition): Promise<DependencyThreadSnapshot> => {
              await scheduler.schedule(Promise.resolve(), `readThread:${condition.threadId}`);
              if (condition.threadId === "prereq") {
                return { turns: [...turns.values()], prs: [] };
              }
              return {
                turns: [],
                prs: [{ pr: makePr(prUrl, { state: "merged", lifecycleState: "merged", mergedAt: 1_000 }), fetchedAt: clock.now() }],
              };
            },
            submit: async (params) => {
              await scheduler.schedule(Promise.resolve(), `submit:${submitMode}`);
              const depId = params.messageOrigin.dependencyId ?? "unknown";
              if (submitMode === "busy") return { status: "busy" };
              submittedById.set(depId, (submittedById.get(depId) ?? 0) + 1);
              return submitMode === "queued"
                ? { status: "queued" }
                : { status: "started", turnId: `turn-${depId}` };
            },
            confirmConsumerIdle: async () => {
              await scheduler.schedule(Promise.resolve(), "confirmConsumerIdle");
              return consumerIdle;
            },
            changed: async () => {},
          });

          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];
          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i]!;
            pendingOps += 1;
            const task = scheduler
              .schedule(Promise.resolve(), `op:${i}:${op.kind}`)
              .then(async () => {
                switch (op.kind) {
                  case "createTurnWait":
                    await coordinator.manage({
                      action: "create",
                      ...consumer,
                      conditions: [{ ...prereq, when: "turn_completed", turnId: op.turnId }],
                      continuation: `Continue after ${op.turnId} #${i}`,
                    });
                    break;
                  case "completeTurn": {
                    const done: AppServerThreadTurnMetadata = { id: op.turnId, status: "completed" };
                    turns.set(op.turnId, done);
                    await coordinator.handleThreadEvent(prereq, done, true);
                    break;
                  }
                  case "armMergeBuild": {
                    const outcome = await coordinator.armMergeBuild(consumer, { url: prUrl, title: "PR #42" });
                    armedResults.push(outcome);
                    break;
                  }
                  case "setSubmitMode":
                    submitMode = op.mode;
                    consumerIdle = op.mode !== "busy";
                    break;
                  case "deliveryProgress": {
                    const dispatching = store.active().find((item) => item.status === "dispatching");
                    if (dispatching) {
                      await coordinator.handleDeliveryProgress({
                        backend: dispatching.backend,
                        threadId: dispatching.threadId,
                        dependencyId: dispatching.id,
                        status: op.status,
                        ...(op.status === "started" ? { turnId: `q-${dispatching.id}` } : {}),
                      });
                    }
                    break;
                  }
                  case "reconcile":
                    await coordinator.reconcile();
                    break;
                  case "clockJump":
                    clock.jump(op.deltaMs);
                    break;
                  case "consumerAvailable":
                    consumerIdle = true;
                    await coordinator.handleThreadEvent(consumer, undefined, true);
                    break;
                  case "archiveConsumer":
                    store.archivedThreads.add("codex:consumer");
                    await coordinator.reconcile();
                    break;
                }
              })
              .catch(() => {})
              .finally(() => {
                pendingOps -= 1;
              });
            opPromises.push(task);
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 500);
          await Promise.allSettled(opPromises);

          // Invariant 1: Every dependency delivers at most once.
          for (const count of submittedById.values()) {
            expect(count).toBeLessThanOrEqual(1);
          }

          // Invariant 2: Concurrent armMergeBuild() calls arm AT MOST ONE merge_build dependency for (consumer, prUrl).
          const mergeBuildWaits = store.listWithCondition(consumer.backend, consumer.threadId, "merge_build");
          expect(mergeBuildWaits.length).toBeLessThanOrEqual(1);
          expect(armedResults.filter((result) => result === "armed").length).toBeLessThanOrEqual(1);

          // Invariant 3: When consumer is unarchived and idle with no uncertain deliveries,
          // reconcile() must admit all ready agent waits (no wait stranded behind stale busyConsumers).
          if (!store.archivedThreads.has("codex:consumer") && !store.hasUncertainDelivery(consumer.backend, consumer.threadId)) {
            submitMode = "started";
            consumerIdle = true;
            let reconcileDone = false;
            const drainPromise = coordinator.reconcile().finally(() => {
              reconcileDone = true;
            });
            await drainSchedulerUntil(scheduler, () => reconcileDone && scheduler.count() === 0, 500);
            await drainPromise;
            const strandedReady = store.active().filter((item) => item.status === "ready");
            expect(strandedReady).toEqual([]);
          }
        },
      ),
      { numRuns: dstRunCount(35) },
    );
  });

  it("serializes concurrent armMergeBuild() calls to arm at most one merge_build wait and re-checks consumer lock after readThread", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const target: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "t1" };
    const prUrl = "https://github.com/pwrdrvr/PwrAgent/pull/99";
    const readGate = deferred<DependencyThreadSnapshot>();
    let releaseRead = false;

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async () => {
        if (!releaseRead) return await readGate.promise;
        return {
          turns: [],
          prs: [{ pr: makePr(prUrl, { state: "merged", lifecycleState: "merged", mergedAt: 1_000 }), fetchedAt: clock.now() }],
        };
      },
      submit: async () => ({ status: "started", turnId: "t-1" }),
      changed: async () => {},
    });

    // Fire two concurrent armMergeBuild calls before readThread resolves.
    const first = coordinator.armMergeBuild(target, { url: prUrl, title: "PR #99" });
    const second = coordinator.armMergeBuild(target, { url: prUrl, title: "PR #99" });
    await new Promise<void>((r) => setImmediate(r));

    releaseRead = true;
    readGate.resolve({
      turns: [],
      prs: [{ pr: makePr(prUrl, { state: "merged", lifecycleState: "merged", mergedAt: 1_000 }), fetchedAt: clock.now() }],
    });

    const results = await Promise.all([first, second]);
    expect(results.sort()).toEqual(["armed", "covered"]);
    expect(store.listWithCondition(target.backend, target.threadId, "merge_build")).toHaveLength(1);

    // Consumer locked while readThread is in flight must return "ineligible".
    const target2: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "t2" };
    const lockGate = deferred<DependencyThreadSnapshot>();
    const coordinator2 = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async () => await lockGate.promise,
      submit: async () => ({ status: "started", turnId: "t-2" }),
      changed: async () => {},
    });
    const third = coordinator2.armMergeBuild(target2, { url: prUrl });
    await new Promise<void>((r) => setImmediate(r));
    store.lockedThreads.add("codex:t2");
    lockGate.resolve({
      turns: [],
      prs: [{ pr: makePr(prUrl, { state: "merged", lifecycleState: "merged", mergedAt: 1_000 }), fetchedAt: clock.now() }],
    });
    expect(await third).toBe("ineligible");
    expect(store.listWithCondition(target2.backend, target2.threadId, "merge_build")).toHaveLength(0);
  });

  it("handles backward wall-clock jumps in reconcile() foreign-PID claim age, handleCiRunObservation(), and handleMergeBuildObservation()", async () => {
    const clock = createVirtualClock(1_700_000_000_000);
    const store = new MemoryThreadDependencyStore();
    const changedItems: ThreadDependency[] = [];
    const ciRunUrl = "https://github.com/pwrdrvr/PwrAgent/actions/runs/12345";
    const prUrl = "https://github.com/pwrdrvr/PwrAgent/pull/77";

    // 1. Seed a foreign-PID dispatching claim (PID 1 is alive on POSIX, or process.ppid) with updatedAt = t0.
    const foreignPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    store.rows.set("dep-foreign", {
      id: "dep-foreign",
      backend: "codex",
      threadId: "t1",
      conditions: [{ backend: "codex", threadId: "p1", when: "marked_done" }],
      mode: "all",
      onFailure: "notify",
      deliver: "agent",
      status: "dispatching",
      dispatchOwnerPid: foreignPid,
      evidence: [],
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });

    // 2. Seed a waiting ci_run dependency and a waiting merge_build dependency.
    store.rows.set("dep-ci", {
      id: "dep-ci",
      backend: "codex",
      threadId: "t2",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: ciRunUrl } }],
      mode: "all",
      onFailure: "notify",
      deliver: "agent",
      status: "waiting",
      evidence: [{ condition: { backend: "codex", threadId: "", when: "ci_run", ciRun: { url: ciRunUrl } }, state: "waiting", reason: "Running", observedAt: clock.now() }],
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    store.rows.set("dep-mb", {
      id: "dep-mb",
      backend: "codex",
      threadId: "t3",
      conditions: [{ backend: "codex", threadId: "t3", when: "merge_build", prUrl }],
      mode: "all",
      onFailure: "notify",
      deliver: "agent",
      status: "waiting",
      evidence: [{ condition: { backend: "codex", threadId: "t3", when: "merge_build", prUrl }, state: "waiting", reason: "Waiting for the merge build", prUrl, observedAt: clock.now() }],
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async () => ({
        turns: [],
        prs: [{ pr: makePr(prUrl, { state: "merged", lifecycleState: "merged", mergedAt: 1_000 }), fetchedAt: clock.now() }],
      }),
      submit: async () => ({ status: "started", turnId: "t-1" }),
      changed: async (dep) => {
        changedItems.push(dep);
      },
    });

    const ciObs = (checkedAt: number): ThreadDependencyCiRunObservation => ({
      runId: 12345,
      status: "in_progress",
      checkedAt,
    });
    const mbObs = (checkedAt: number): ThreadDependencyMergeBuildObservation => ({
      status: "running",
      checkedAt,
    });

    await coordinator.handleCiRunObservation(ciRunUrl, ciObs(clock.now()));
    await coordinator.handleMergeBuildObservation(prUrl, mbObs(clock.now()));
    const announcedBeforeJump = changedItems.length;

    // Jump wall clock backward by 1 hour.
    clock.jump(-3_600_000);

    // Foreign-PID dispatching claim with updatedAt > now must be flagged interrupted instead of kept alive for 1 hour.
    await coordinator.reconcile();
    expect(store.get("codex", "t1", "dep-foreign")?.error).toMatch(/interrupted/i);

    // Unchanged CI run and merge-build checks must re-announce across backward clock jumps.
    await coordinator.handleCiRunObservation(ciRunUrl, ciObs(clock.now()));
    expect(changedItems.filter((item) => item.id === "dep-ci").length).toBeGreaterThanOrEqual(2);

    await coordinator.handleMergeBuildObservation(prUrl, mbObs(clock.now()));
    expect(changedItems.filter((item) => item.id === "dep-mb").length).toBeGreaterThanOrEqual(2);
    expect(changedItems.length).toBeGreaterThan(announcedBeforeJump + 2);
  });

  it("unblocks sibling ready waits when handleDeliveryProgress settles an interrupted or cancelled delivery", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const submittedIds: string[] = [];

    // Seed an interrupted dispatching claim (error set by reconcile after a quiet restart)
    // AND a sibling ready wait blocked behind it by hasUncertainDelivery().
    store.rows.set("dep-interrupted", {
      id: "dep-interrupted",
      backend: "codex",
      threadId: "t1",
      conditions: [{ backend: "codex", threadId: "p1", when: "marked_done" }],
      mode: "all",
      onFailure: "notify",
      deliver: "agent",
      status: "dispatching",
      error: "Continuation delivery was interrupted.",
      evidence: [{ condition: { backend: "codex", threadId: "p1", when: "marked_done" }, state: "satisfied", reason: "Done", observedAt: 1_000 }],
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    store.rows.set("dep-sibling", {
      id: "dep-sibling",
      backend: "codex",
      threadId: "t1",
      conditions: [{ backend: "codex", threadId: "p2", when: "marked_done" }],
      mode: "all",
      onFailure: "notify",
      deliver: "agent",
      status: "ready",
      outcome: "success",
      evidence: [{ condition: { backend: "codex", threadId: "p2", when: "marked_done" }, state: "satisfied", reason: "Done", observedAt: 1_000 }],
      createdAt: 2_000,
      updatedAt: 2_000,
    });

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async () => ({ turns: [], prs: [] }),
      submit: async (params) => {
        submittedIds.push(params.messageOrigin.dependencyId ?? "unknown");
        return { status: "started", turnId: "turn-sibling" };
      },
      changed: async () => {},
    });

    // When dep-interrupted's restored queue entry reports `started`, it clears the uncertain delivery
    // AND must immediately admit the blocked sibling ready wait!
    await coordinator.handleDeliveryProgress({
      backend: "codex",
      threadId: "t1",
      dependencyId: "dep-interrupted",
      status: "started",
      turnId: "turn-restored",
    });

    expect(store.get("codex", "t1", "dep-interrupted")?.status).toBe("delivered");
    expect(submittedIds).toEqual(["dep-sibling"]);
    expect(store.get("codex", "t1", "dep-sibling")?.status).toBe("delivered");
  });

  it("recovers stale busyConsumers on manage(create) and reconcile() when a waiting dependency becomes ready", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const consumer: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "c1" };
    const prereq: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "p1" };
    let busy = true;
    let pTurn2Done = false;
    const submittedIds: string[] = [];

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async (condition): Promise<DependencyThreadSnapshot> => {
        if (condition.threadId === "p1") {
          return {
            turns: [
              { id: "p-turn-1", status: "completed" },
              { id: "p-turn-2", status: pTurn2Done ? "completed" : "in_progress" },
            ],
            prs: [],
          };
        }
        return { turns: [], prs: [] };
      },
      submit: async (params) => {
        if (busy) return { status: "busy" };
        submittedIds.push(params.messageOrigin.dependencyId ?? "unknown");
        return { status: "started", turnId: "t-ok" };
      },
      confirmConsumerIdle: async () => !busy,
      changed: async () => {},
    });

    // 1. Latch c1 in busyConsumers via dep-1, then cancel dep-1 so no ready waits remain.
    const created1 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "First",
    });
    const dep1Id = created1.dependencies[0]!.id;
    expect(store.get("codex", "c1", dep1Id)?.status).toBe("ready");
    await coordinator.manage({ action: "cancel", ...consumer, dependencyId: dep1Id });

    // 2. Consumer becomes idle (no thread event fired). Creating a new immediately-ready wait
    // must probe confirmConsumerIdle and admit it instead of stranding it behind the stale busy latch!
    busy = false;
    clock.advance(10);
    const created2 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Second",
    });
    const dep2Id = created2.dependencies.find((dep) => dep.continuation === "Second")!.id;
    expect(store.get("codex", "c1", dep2Id)?.status).toBe("delivered");
    expect(submittedIds).toContain(dep2Id);

    // 3. Re-latch busyConsumers via dep-3 (ready), cancel dep-3, create waiting dep-4, then make
    // consumer idle AND complete p-turn-2 before calling reconcile().
    busy = true;
    clock.advance(10);
    const created3 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Third",
    });
    const dep3Id = created3.dependencies.find((dep) => dep.continuation === "Third")!.id;
    await coordinator.manage({ action: "cancel", ...consumer, dependencyId: dep3Id });

    clock.advance(10);
    const created4 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-2" }],
      continuation: "Fourth",
    });
    const dep4Id = created4.dependencies.find((dep) => dep.continuation === "Fourth")!.id;
    expect(store.get("codex", "c1", dep4Id)?.status).toBe("waiting");

    busy = false;
    pTurn2Done = true;
    await coordinator.reconcile();
    expect(store.get("codex", "c1", dep4Id)?.status).toBe("delivered");
    expect(submittedIds).toContain(dep4Id);
  });

  it("does not strand existing ready waits or jump FIFO order when createLocked() runs on a busyConsumers-latched thread", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const consumer: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "c1" };
    const prereq: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "p1" };
    let busy = true;
    let confirmCalls = 0;
    const completedTurns = new Set<string>(["p-turn-1"]);
    const submittedIds: string[] = [];

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async (condition): Promise<DependencyThreadSnapshot> => {
        if (condition.threadId === "p1") {
          return {
            turns: [
              ...[...completedTurns].map((id) => ({ id, status: "completed" as const })),
              { id: "p-turn-2", status: "in_progress" as const },
            ],
            prs: [],
          };
        }
        return { turns: [], prs: [] };
      },
      confirmConsumerIdle: async () => {
        confirmCalls += 1;
        return !busy;
      },
      submit: async (params) => {
        if (busy) return { status: "busy" };
        busy = true;
        submittedIds.push(params.messageOrigin.dependencyId!);
        return { status: "started", turnId: `turn-${submittedIds.length}` };
      },
      changed: async () => {},
    });

    // 1. dep1 becomes ready while c1 is busy -> latches busyConsumers.
    const created1 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Existing ready wait",
    });
    const dep1Id = created1.dependencies.find((dep) => dep.continuation === "Existing ready wait")!.id;
    expect(store.get("codex", "c1", dep1Id)?.status).toBe("ready");

    // 2. c1 becomes idle (missed idle event). Registering an unmet waiting dep2 must NOT
    // probe confirmConsumerIdle or clear busyConsumers, or dep1 would be stranded on list().
    busy = false;
    clock.advance(10);
    const created2 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-2" }],
      continuation: "Still waiting",
    });
    const dep2Id = created2.dependencies.find((dep) => dep.continuation === "Still waiting")!.id;
    expect(store.get("codex", "c1", dep2Id)?.status).toBe("waiting");
    expect(confirmCalls).toBe(0);

    // Opening Continue After (manage list) must still see busyConsumers latched and recover dep1.
    await coordinator.manage({ action: "list", ...consumer });
    expect(confirmCalls).toBe(1);
    expect(store.get("codex", "c1", dep1Id)?.status).toBe("delivered");
    expect(submittedIds).toEqual([dep1Id]);

    // 3. Even when a newly registered wait IS immediately ready on a busyConsumers-latched thread,
    // recovery must admit existing ready dep3 ahead of newly created dep4 in FIFO order.
    await coordinator.manage({ action: "cancel", ...consumer, dependencyId: dep2Id });
    completedTurns.add("p-turn-3");
    completedTurns.add("p-turn-4");
    busy = true;
    confirmCalls = 0;
    submittedIds.length = 0;

    clock.advance(10);
    const created3 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-3" }],
      continuation: "First ready",
    });
    const dep3Id = created3.dependencies.find((dep) => dep.continuation === "First ready")!.id;
    expect(store.get("codex", "c1", dep3Id)?.status).toBe("ready");

    busy = false;
    clock.advance(10);
    const created4 = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-4" }],
      continuation: "Second ready",
    });
    const dep4Id = created4.dependencies.find((dep) => dep.continuation === "Second ready")!.id;
    expect(confirmCalls).toBe(1);
    expect(submittedIds).toEqual([dep3Id]);
    expect(store.get("codex", "c1", dep3Id)?.status).toBe("delivered");
    expect(store.get("codex", "c1", dep4Id)?.status).toBe("ready");
  });

  it("does not leak queuedDeliveries or poison busyConsumers when a claim is revoked during submit()", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const consumer: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "c1" };
    const prereq: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "p1" };
    let submitResult: "busy" | "queued" | "started" = "busy";
    let revokeDuringSubmit = true;
    const submittedIds: string[] = [];
    const seenSubmitDepIds: string[] = [];

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async (condition): Promise<DependencyThreadSnapshot> => {
        if (condition.threadId === "p1") {
          return { turns: [{ id: "p-turn-1", status: "completed" }], prs: [] };
        }
        return { turns: [], prs: [] };
      },
      submit: async (params) => {
        const depId = params.messageOrigin.dependencyId!;
        seenSubmitDepIds.push(depId);
        if (revokeDuringSubmit) {
          // Simulate external cancellation/revocation while submit() is in flight.
          const row = store.rows.get(depId)!;
          store.rows.set(depId, { ...row, status: "cancelled", updatedAt: clock.advance(10) });
        }
        if (submitResult === "started") submittedIds.push(depId);
        return submitResult === "started" ? { status: "started", turnId: "ok" } : { status: submitResult };
      },
      changed: async () => {},
    });

    // 1. Revoked claim returning "busy" must NOT latch busyConsumers for a future wait on the same thread.
    await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Revoked busy",
    });

    revokeDuringSubmit = false;
    submitResult = "started";
    clock.advance(10);
    const second = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Fresh after busy",
    });
    const dep2Id = second.dependencies.find((dep) => dep.continuation === "Fresh after busy")!.id;
    expect(store.get("codex", "c1", dep2Id)?.status).toBe("delivered");
    expect(submittedIds).toEqual([dep2Id]);

    // 2. Revoked claim returning "queued" must NOT retain a stale queuedDeliveries entry.
    revokeDuringSubmit = true;
    submitResult = "queued";
    clock.advance(10);
    await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Revoked queued",
    });
    const revokedQueuedId = seenSubmitDepIds.at(-1)!;
    const revokedRow = store.rows.get(revokedQueuedId)!;
    expect(revokedRow.status).toBe("cancelled");

    // Re-insert the same identity as an orphan dispatching row (e.g. deterministic-ID reuse / restart):
    // without a leaked queuedDeliveries entry, reconcile() must flag it interrupted and
    // handleDeliveryProgress(cancelled) must NOT treat it as admitted by this process.
    store.rows.set(revokedQueuedId, {
      ...revokedRow,
      status: "dispatching",
      dispatchOwnerPid: process.pid,
      error: undefined,
      updatedAt: clock.advance(10),
    });
    await coordinator.reconcile();
    expect(store.get("codex", "c1", revokedQueuedId)?.error).toContain("interrupted");

    await coordinator.handleDeliveryProgress({
      ...consumer,
      dependencyId: revokedQueuedId,
      status: "cancelled",
    });
    expect(store.get("codex", "c1", revokedQueuedId)?.status).toBe("dispatching");
  });

  it("clears queuedDeliveries when queued claims are dismissed, bulk-dismissed, or retired on archive", async () => {
    const clock = createVirtualClock();
    const store = new MemoryThreadDependencyStore();
    const consumer: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "c1" };
    const prereq: { backend: AppServerBackendKind; threadId: string } = { backend: "codex", threadId: "p1" };

    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: clock.now,
      readThread: async (condition): Promise<DependencyThreadSnapshot> => {
        if (condition.threadId === "p1") {
          return { turns: [{ id: "p-turn-1", status: "completed" }], prs: [] };
        }
        return { turns: [], prs: [] };
      },
      submit: async () => ({ status: "queued" }),
      changed: async () => {},
    });

    const assertNotInQueuedDeliveries = async (depId: string): Promise<void> => {
      const row = store.rows.get(depId)!;
      store.rows.set(depId, {
        ...row,
        status: "dispatching",
        dispatchOwnerPid: process.pid,
        error: undefined,
        updatedAt: clock.advance(10),
      });
      await coordinator.reconcile();
      expect(store.get("codex", "c1", depId)?.error).toContain("interrupted");
      // Clean up so the next scenario has no uncertain delivery blocking admission.
      await coordinator.manage({ action: "dismiss", ...consumer, dependencyId: depId });
    };

    // 1. dismiss clears queuedDeliveries.
    const d = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Dismiss queued",
    });
    const depDismissId = d.dependencies.find((dep) => dep.continuation === "Dismiss queued")!.id;
    expect(store.get("codex", "c1", depDismissId)?.status).toBe("dispatching");
    store.rows.set(depDismissId, { ...store.rows.get(depDismissId)!, error: "uncertain delivery" });
    await coordinator.manage({ action: "dismiss", ...consumer, dependencyId: depDismissId });
    await assertNotInQueuedDeliveries(depDismissId);

    // 2. dismissMany clears queuedDeliveries.
    clock.advance(10);
    const dm = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "DismissMany queued",
    });
    const depDismissManyId = dm.dependencies.find((dep) => dep.continuation === "DismissMany queued")!.id;
    expect(store.get("codex", "c1", depDismissManyId)?.status).toBe("dispatching");
    store.rows.set(depDismissManyId, { ...store.rows.get(depDismissManyId)!, error: "uncertain delivery" });
    await coordinator.manage({ action: "dismiss", ...consumer, dependencyIds: [depDismissManyId] });
    await assertNotInQueuedDeliveries(depDismissManyId);

    // 3. retireForArchivedThread clears queuedDeliveries.
    clock.advance(10);
    const a = await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Archive queued",
    });
    const depArchiveId = a.dependencies.find((dep) => dep.continuation === "Archive queued")!.id;
    expect(store.get("codex", "c1", depArchiveId)?.status).toBe("dispatching");
    store.archivedThreads.add("codex:c1");
    // Trigger evaluate() on the archived consumer so retireForArchivedThread runs.
    await coordinator.manage({
      action: "create",
      ...consumer,
      conditions: [{ ...prereq, when: "turn_completed", turnId: "p-turn-1" }],
      continuation: "Trigger archive retirement",
    });
    expect(store.get("codex", "c1", depArchiveId)?.status).toBe("cancelled");
    store.archivedThreads.delete("codex:c1");
    await assertNotInQueuedDeliveries(depArchiveId);
  });
});
