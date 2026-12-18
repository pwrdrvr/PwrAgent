import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadDependency, ThreadDependencyEvidence } from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rules (waiting-on-work skill, "Holding a wait open"; the `hold` action on
 * manage_thread_dependencies):
 *
 * - A hold records why a `marked_done` prerequisite is not done yet. It never
 *   satisfies the wait: a wait fires exactly when its prerequisites are
 *   marked done or settled, as if no hold had been recorded.
 * - While the wait waits, each open prerequisite shows its latest hold, and
 *   nothing else rewrites it: turn ends, availability and notices keep it.
 * - Marking a prerequisite done, or settling its thread, ends its hold.
 * - A hold on a wait that is no longer waiting, or on a prerequisite already
 *   done, is refused and changes nothing.
 *
 * The model keeps, per wait, its mode and per worker whether it is done and
 * its latest hold. It is the oracle for when each wait fires and for every
 * open prerequisite's hold.
 */

const BACKEND: AppServerBackendKind = "codex";
const WORKERS = ["w1", "w2", "w3"] as const;
const NOTES = ["Waiting for an operator-started review", "Waiting for CI on the rebased head", "Waiting for the Windows run"] as const;
type Worker = (typeof WORKERS)[number];

type Op =
  | { kind: "register"; workers: Worker[]; mode: "all" | "any" }
  | { kind: "hold"; worker: Worker; pick: number; note: number; operator: boolean }
  | { kind: "markDone"; worker: Worker; pick: number }
  | { kind: "settle"; worker: Worker }
  | { kind: "turnEnd"; worker: Worker }
  | { kind: "idle"; worker: Worker }
  | { kind: "cancel"; pick: number };

const workerArb = fc.constantFrom(...WORKERS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("register" as const),
    workers: fc.uniqueArray(workerArb, { minLength: 1, maxLength: 3 }),
    mode: fc.constantFrom("all" as const, "any" as const),
  }) },
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("hold" as const), worker: workerArb, pick: fc.nat(5),
    note: fc.nat(NOTES.length - 1), operator: fc.boolean(),
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("markDone" as const), worker: workerArb, pick: fc.nat(5) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("settle" as const), worker: workerArb }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("turnEnd" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("idle" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat(5) }) },
);

type ModelHold = { note: string; blockedOn?: "operator" };
type ModelWait = {
  mode: "all" | "any";
  workers: Worker[];
  done: Set<Worker>;
  holds: Map<Worker, ModelHold>;
  /** Fired or cancelled: no longer waiting. */
  ended: boolean;
};

function createWorld() {
  const store = new MemoryThreadDependencyStore();
  let turns = 0;
  let clock = 1_000;
  const coordinator = new ThreadDependencyCoordinator({
    store,
    now: () => ++clock,
    readThread: async () => ({ turns: [], prs: [] }),
    submit: async () => ({ status: "started", turnId: `continuation-${++turns}` }),
    changed: async () => {},
    notifyPrerequisite: async () => "told",
  });
  return { store, coordinator, model: new Map<string, ModelWait>(), turns: new Map<Worker, number>() };
}
type World = ReturnType<typeof createWorld>;

/** Waiting waits that name the worker, in a stable order the model shares. */
function waitingNaming(world: World, worker: Worker): ThreadDependency[] {
  return world.store.active()
    .filter((item) => item.status === "waiting" && item.conditions.some((condition) => condition.threadId === worker))
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

function fires(wait: ModelWait): boolean {
  return wait.mode === "all" ? wait.workers.every((worker) => wait.done.has(worker)) : wait.workers.some((worker) => wait.done.has(worker));
}

/** After a prerequisite is decided, the model ends every wait it now fires. */
function settleModel(world: World): void {
  for (const wait of world.model.values()) if (!wait.ended && fires(wait)) wait.ended = true;
}

async function apply(world: World, op: Op): Promise<void> {
  const { coordinator, model } = world;
  switch (op.kind) {
    case "register": {
      const before = new Set(world.store.active().map((item) => item.id));
      await coordinator.manage({
        action: "create", backend: BACKEND, threadId: "orchestrator", mode: op.mode,
        continuation: "Read the workers' reports and merge their branches.",
        conditions: op.workers.map((worker) => ({ backend: BACKEND, threadId: worker, when: "marked_done" as const })),
      }, undefined, "agent:orchestrator");
      // An identical active wait is reused rather than added.
      for (const item of world.store.active()) {
        if (!before.has(item.id)) model.set(item.id, { mode: op.mode, workers: [...op.workers], done: new Set(), holds: new Map(), ended: false });
      }
      return;
    }
    case "hold": {
      const wait = waitingNaming(world, op.worker)[op.pick % Math.max(1, waitingNaming(world, op.worker).length)];
      if (!wait) return;
      const conditionIndex = wait.conditions.findIndex((condition) => condition.threadId === op.worker);
      const entry = model.get(wait.id)!;
      const note = NOTES[op.note]!;
      const result = await coordinator.manage({
        action: "hold", backend: wait.backend, threadId: wait.threadId, dependencyId: wait.id, conditionIndex, note,
        ...op.operator ? { blockedOn: "operator" as const } : {},
      }, undefined, `agent:${op.worker}`).then(() => "held" as const, (error: unknown) => error);
      if (entry.done.has(op.worker)) {
        // Already marked done: the hold is refused.
        expect(result, `holding ${op.worker}'s finished prerequisite was accepted`).toBeInstanceOf(Error);
        return;
      }
      expect(result, `holding ${op.worker}'s open prerequisite failed: ${String(result)}`).toBe("held");
      entry.holds.set(op.worker, { note, ...op.operator ? { blockedOn: "operator" } : {} });
      return;
    }
    case "markDone": {
      const waits = waitingNaming(world, op.worker);
      const wait = waits[op.pick % Math.max(1, waits.length)];
      if (!wait) return;
      const conditionIndex = wait.conditions.findIndex((condition) => condition.threadId === op.worker);
      const entry = model.get(wait.id)!;
      const result = await coordinator.manage({ action: "mark_done", backend: wait.backend, threadId: wait.threadId,
        dependencyId: wait.id, conditionIndex, note: "Finished" }, undefined, `agent:${op.worker}`)
        .then(() => "marked" as const, (error: unknown) => error);
      if (entry.done.has(op.worker)) return;
      expect(result, `marking ${op.worker} done failed: ${String(result)}`).toBe("marked");
      entry.done.add(op.worker);
      entry.holds.delete(op.worker);
      settleModel(world);
      return;
    }
    case "settle":
      await coordinator.markSettledPrerequisitesDone([{ backend: BACKEND, threadId: op.worker }]);
      for (const wait of model.values()) {
        if (wait.ended || !wait.workers.includes(op.worker)) continue;
        wait.done.add(op.worker);
        wait.holds.delete(op.worker);
      }
      settleModel(world);
      return;
    case "turnEnd": {
      const turn = (world.turns.get(op.worker) ?? 0) + 1;
      world.turns.set(op.worker, turn);
      await coordinator.handleThreadEvent({ backend: BACKEND, threadId: op.worker }, { id: `${op.worker}:${turn}`, status: "completed" }, true);
      return;
    }
    case "idle":
      await coordinator.handleThreadEvent({ backend: BACKEND, threadId: op.worker }, undefined, true);
      return;
    case "cancel": {
      const waits = world.store.active().filter((item) => item.status === "waiting")
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
      const wait = waits[op.pick % Math.max(1, waits.length)];
      if (!wait) return;
      await coordinator.manage({ action: "cancel", backend: wait.backend, threadId: wait.threadId, dependencyId: wait.id });
      model.get(wait.id)!.ended = true;
      return;
    }
  }
}

function evidenceFor(item: ThreadDependency, worker: Worker): ThreadDependencyEvidence | undefined {
  const condition = item.conditions.find((entry) => entry.threadId === worker);
  return item.evidence.find((entry) => JSON.stringify(entry.condition) === JSON.stringify(condition));
}

function checkInvariants(world: World): void {
  for (const [id, wait] of world.model) {
    const stored = world.store.rows.get(id) ?? [...world.store.rows.values()].find((item) => item.id === id);
    expect(stored, `wait ${id} vanished`).toBeDefined();
    // A hold never satisfies a wait: it fires exactly when the model says.
    expect(stored!.status === "waiting", `wait ${id} (${wait.mode} of ${wait.workers.join(", ")}, done ${[...wait.done].join(", ") || "none"}) is ${stored!.status}`)
      .toBe(!wait.ended);
    if (wait.ended) continue;
    for (const worker of wait.workers) {
      const evidence = evidenceFor(stored!, worker);
      if (wait.done.has(worker)) {
        expect(evidence?.state, `${worker} on ${id} should be satisfied`).toBe("satisfied");
        expect(evidence?.hold, `${worker} on ${id} kept a hold after it was done`).toBeUndefined();
        continue;
      }
      expect(evidence?.state ?? "waiting", `${worker} on ${id} is open`).toBe("waiting");
      const expected = wait.holds.get(worker);
      const actual = evidence?.hold ? { note: evidence.hold.note, ...evidence.hold.blockedOn ? { blockedOn: evidence.hold.blockedOn } : {} } : undefined;
      expect(actual, `${worker}'s hold on ${id}`).toEqual(expected);
      if (evidence?.hold) expect(evidence.hold.heldBy).toBe(`agent:${worker}`);
    }
  }
}

async function run(ops: readonly Op[]): Promise<World> {
  const world = createWorld();
  for (const op of ops) {
    await apply(world, op);
    checkInvariants(world);
  }
  return world;
}

describe("marked_done holds", () => {
  it("say why a prerequisite is open without ever satisfying its wait", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 24, size: "max" }), async (ops) => {
      await run(ops);
    }), { numRuns: 60 });
  });

  it("keeps a hold through the held thread's later turns and availability", async () => {
    const world = await run([
      { kind: "register", workers: ["w1"], mode: "all" },
      { kind: "hold", worker: "w1", pick: 0, note: 0, operator: true },
      { kind: "turnEnd", worker: "w1" },
      { kind: "idle", worker: "w1" },
    ]);
    const [wait] = world.store.active();
    expect(wait!.status).toBe("waiting");
    expect(wait!.evidence[0]!.hold).toMatchObject({ note: NOTES[0], blockedOn: "operator", heldBy: "agent:w1" });
  });

  it("replaces a hold, and lifts the operator flag when the new one omits it", async () => {
    const world = await run([
      { kind: "register", workers: ["w1"], mode: "all" },
      { kind: "hold", worker: "w1", pick: 0, note: 0, operator: true },
      { kind: "hold", worker: "w1", pick: 0, note: 1, operator: false },
    ]);
    const hold = world.store.active()[0]!.evidence[0]!.hold!;
    expect(hold.note).toBe(NOTES[1]);
    expect(hold.blockedOn).toBeUndefined();
  });

  it("ends the hold when the prerequisite is marked done or settled", async () => {
    const world = await run([
      { kind: "register", workers: ["w1", "w2"], mode: "all" },
      { kind: "hold", worker: "w1", pick: 0, note: 0, operator: true },
      { kind: "hold", worker: "w2", pick: 0, note: 1, operator: false },
      { kind: "markDone", worker: "w1", pick: 0 },
      { kind: "settle", worker: "w2" },
    ]);
    // Both prerequisites are decided, so the wait fired despite the holds.
    expect(world.store.active().filter((item) => item.status === "waiting")).toEqual([]);
  });

  it("writes nothing when the same hold is repeated", async () => {
    const world = await run([
      { kind: "register", workers: ["w1"], mode: "all" },
      { kind: "hold", worker: "w1", pick: 0, note: 0, operator: true },
    ]);
    const before = world.store.active()[0]!;
    await apply(world, { kind: "hold", worker: "w1", pick: 0, note: 0, operator: true });
    expect(world.store.active()[0]!.updatedAt).toBe(before.updatedAt);
    expect(world.store.active()[0]!.evidence[0]!.hold!.heldAt).toBe(before.evidence[0]!.hold!.heldAt);
  });

  it.each([
    [{ note: "" }, /note is required/],
    [{ note: "x".repeat(501) }, /at most 500/],
    [{ note: "Waiting", blockedOn: "reviewer" }, /blockedOn must be "operator"/],
  ])("refuses a malformed hold %#", async (fields, message) => {
    const world = await run([{ kind: "register", workers: ["w1"], mode: "all" }]);
    const [wait] = world.store.active();
    await expect(world.coordinator.manage({
      action: "hold", backend: BACKEND, threadId: "orchestrator", dependencyId: wait!.id, ...fields,
    } as Parameters<ThreadDependencyCoordinator["manage"]>[0], undefined, "agent:w1")).rejects.toThrow(message);
    expect(world.store.active()[0]!.evidence[0]?.hold).toBeUndefined();
  });
});
