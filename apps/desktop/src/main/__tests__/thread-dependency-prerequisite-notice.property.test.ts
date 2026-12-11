import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { DependencyPrerequisiteNoticeWait } from "@pwragent/shared/contracts/thread-system-messages";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rule (docs/thread-dependencies.md, "Telling the prerequisite thread"): a
 * `marked_done` wait never stays silent toward a local prerequisite thread
 * that has finished its work turn. Once that thread's latest turn completed
 * and it is idle, unlocked and its prompt cache is still warm, it has been
 * told about the wait, and no wait tells a thread twice.
 *
 * The model is the owner's view of each worker: working, locked, how its
 * latest turn ended, and whether its cache is warm. The notice port answers
 * like the owner: busy while the worker works or is locked, when its latest
 * turn did not complete, or when the cache went cold since then; told
 * otherwise, and the told notice starts a turn on the worker. `cool` lets
 * the warm window pass; such a worker is told after its next turn instead.
 */

const BACKEND: AppServerBackendKind = "codex";
const WORKERS = ["w1", "w2", "w3"] as const;
const CONSUMERS = ["orchestrator-a", "orchestrator-b"] as const;
type Worker = (typeof WORKERS)[number];
type Consumer = (typeof CONSUMERS)[number];

type Op =
  | { kind: "register"; consumer: Consumer; workers: Worker[] }
  | { kind: "start"; worker: Worker }
  | { kind: "end"; worker: Worker; status: "completed" | "interrupted" | "failed" }
  | { kind: "idle"; worker: Worker }
  | { kind: "lock"; worker: Worker }
  | { kind: "unlock"; worker: Worker }
  | { kind: "markDone"; worker: Worker; pick: number }
  | { kind: "cancel"; pick: number }
  | { kind: "cool" };

const workerArb = fc.constantFrom(...WORKERS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("register" as const),
    consumer: fc.constantFrom(...CONSUMERS),
    workers: fc.uniqueArray(workerArb, { minLength: 1, maxLength: 3 }),
  }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("start" as const), worker: workerArb }) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("end" as const), worker: workerArb,
    status: fc.constantFrom("completed" as const, "completed" as const, "interrupted" as const, "failed" as const),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("idle" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("lock" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("unlock" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("markDone" as const), worker: workerArb, pick: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cool" as const }) },
);

type WorkerState = { working: boolean; locked: boolean; latest?: "completed" | "interrupted" | "failed"; turns: number; warm: boolean };

function createWorld() {
  const store = new MemoryThreadDependencyStore();
  const workers = new Map<string, WorkerState>(WORKERS.map((worker) => [worker, { working: false, locked: false, turns: 0, warm: false }]));
  /** Every notice the port accepted, as `dependencyId worker`. */
  const told: string[] = [];
  const coordinator = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    submit: async () => ({ status: "started", turnId: "continuation" }),
    changed: async () => {},
    notifyPrerequisite: async (target, waits: DependencyPrerequisiteNoticeWait[], { justEnded }) => {
      const worker = workers.get(target.threadId);
      if (!worker || worker.working || worker.locked || worker.latest !== "completed" || !(justEnded || worker.warm)) return "busy";
      for (const wait of waits) told.push(`${wait.dependencyId} ${target.threadId}`);
      // The notice is a turn on the worker.
      worker.working = true;
      worker.turns += 1;
      return "told";
    },
  });
  return { store, workers, told, coordinator };
}

async function apply(world: ReturnType<typeof createWorld>, op: Op): Promise<void> {
  const { coordinator, workers, store } = world;
  switch (op.kind) {
    case "register":
      await coordinator.manage({
        action: "create", backend: BACKEND, threadId: op.consumer, mode: "all",
        continuation: "Merge the workers' branches.",
        conditions: op.workers.map((worker) => ({ backend: BACKEND, threadId: worker, when: "marked_done" as const })),
      }, undefined, "agent:orchestrator");
      return;
    case "start": {
      const worker = workers.get(op.worker)!;
      if (worker.working) return;
      worker.working = true;
      worker.turns += 1;
      return;
    }
    case "end": {
      const worker = workers.get(op.worker)!;
      if (!worker.working) return;
      worker.working = false;
      worker.latest = op.status;
      worker.warm = true;
      await coordinator.handleThreadEvent({ backend: BACKEND, threadId: op.worker }, { id: `${op.worker}:${worker.turns}`, status: op.status }, true);
      return;
    }
    case "idle":
      // A redundant availability event, such as a status notification.
      if (!workers.get(op.worker)!.working) await coordinator.handleThreadEvent({ backend: BACKEND, threadId: op.worker }, undefined, true);
      return;
    case "lock":
      workers.get(op.worker)!.locked = true;
      return;
    case "unlock": {
      const worker = workers.get(op.worker)!;
      if (!worker.locked) return;
      worker.locked = false;
      await coordinator.handleThreadEvent({ backend: BACKEND, threadId: op.worker }, undefined, true);
      return;
    }
    case "markDone": {
      const waits = store.active().filter((item) => item.status === "waiting"
        && item.conditions.some((condition) => condition.threadId === op.worker));
      const wait = waits[op.pick % Math.max(1, waits.length)];
      if (!wait) return;
      const conditionIndex = wait.conditions.findIndex((condition) => condition.threadId === op.worker);
      await coordinator.manage({ action: "mark_done", backend: wait.backend, threadId: wait.threadId, dependencyId: wait.id, conditionIndex, note: "Done" },
        undefined, `agent:${op.worker}`).catch(() => undefined);
      return;
    }
    case "cool":
      for (const worker of workers.values()) worker.warm = false;
      return;
    case "cancel": {
      const waits = store.active().filter((item) => item.status === "waiting");
      const wait = waits[op.pick % Math.max(1, waits.length)];
      if (wait) await coordinator.manage({ action: "cancel", backend: wait.backend, threadId: wait.threadId, dependencyId: wait.id });
      return;
    }
  }
}

function unmetWorkers(item: ThreadDependency): string[] {
  return item.conditions.flatMap((condition) => {
    const entry = item.evidence.find((evidence) => JSON.stringify(evidence.condition) === JSON.stringify(condition));
    return entry?.state === "satisfied" ? [] : [condition.threadId];
  });
}

function checkInvariants(world: ReturnType<typeof createWorld>): void {
  // No wait tells a thread twice.
  const counts = new Map<string, number>();
  for (const notice of world.told) counts.set(notice, (counts.get(notice) ?? 0) + 1);
  for (const [notice, count] of counts) expect(count, `told twice: ${notice}`).toBe(1);
  // A waiting wait is not silent toward a worker that finished its turn.
  for (const item of world.store.active()) {
    if (item.status !== "waiting") continue;
    for (const workerId of unmetWorkers(item)) {
      const worker = world.workers.get(workerId)!;
      if (worker.working || worker.locked || worker.latest !== "completed" || !worker.warm) continue;
      expect(counts.get(`${item.id} ${workerId}`), `${workerId} finished its turn but was never told about ${item.threadId}'s wait`).toBe(1);
    }
  }
}

async function run(ops: readonly Op[]): Promise<ReturnType<typeof createWorld>> {
  const world = createWorld();
  for (const op of ops) {
    await apply(world, op);
    checkInvariants(world);
  }
  return world;
}

describe("marked_done prerequisite notices", () => {
  it("tells each finished prerequisite thread about a wait once", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 30, size: "max" }), async (ops) => {
      await run(ops);
    }), { numRuns: 60 });
  });

  // Shrunk counterexample on the pre-notice coordinator: workers created by
  // a handoff finish their turns after the wait exists, and nothing told them.
  it("tells workers that finish after the wait is registered", async () => {
    const world = await run([
      { kind: "start", worker: "w1" },
      { kind: "start", worker: "w2" },
      { kind: "register", consumer: "orchestrator-a", workers: ["w1", "w2"] },
      { kind: "end", worker: "w1", status: "completed" },
      { kind: "end", worker: "w2", status: "completed" },
    ]);
    expect(world.told.sort()).toEqual(world.store.active().flatMap((item) => [`${item.id} w1`, `${item.id} w2`]).sort());
    const [wait] = world.store.active();
    expect(wait!.evidence.every((entry) => entry.notifiedAt !== undefined)).toBe(true);
  });

  it("tells an already idle worker at registration and not again after the notice's own turn", async () => {
    const world = await run([
      { kind: "start", worker: "w1" },
      { kind: "end", worker: "w1", status: "completed" },
      { kind: "register", consumer: "orchestrator-a", workers: ["w1"] },
      { kind: "end", worker: "w1", status: "completed" },
      { kind: "idle", worker: "w1" },
    ]);
    expect(world.told).toHaveLength(1);
  });

  it("leaves a worker that went cold before the wait alone until its next turn ends", async () => {
    const world = await run([
      { kind: "start", worker: "w1" },
      { kind: "end", worker: "w1", status: "completed" },
      { kind: "cool" },
      { kind: "register", consumer: "orchestrator-a", workers: ["w1"] },
      { kind: "idle", worker: "w1" },
    ]);
    expect(world.told).toHaveLength(0);
    await apply(world, { kind: "start", worker: "w1" });
    await apply(world, { kind: "end", worker: "w1", status: "completed" });
    expect(world.told).toHaveLength(1);
  });

  it("waits out a lock and an interrupted turn", async () => {
    const world = await run([
      { kind: "start", worker: "w1" },
      { kind: "register", consumer: "orchestrator-a", workers: ["w1"] },
      { kind: "end", worker: "w1", status: "interrupted" },
      { kind: "start", worker: "w1" },
      { kind: "lock", worker: "w1" },
      { kind: "end", worker: "w1", status: "completed" },
    ]);
    expect(world.told).toHaveLength(0);
    await apply(world, { kind: "unlock", worker: "w1" });
    expect(world.told).toHaveLength(1);
  });

  it("does not tell a worker about a wait it already marked done", async () => {
    const world = await run([
      { kind: "start", worker: "w1" },
      { kind: "register", consumer: "orchestrator-a", workers: ["w1", "w2"] },
      { kind: "markDone", worker: "w1", pick: 0 },
      { kind: "end", worker: "w1", status: "completed" },
    ]);
    expect(world.told).toHaveLength(0);
  });
});
