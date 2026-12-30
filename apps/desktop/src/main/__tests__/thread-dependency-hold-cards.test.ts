import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { dependencyHoldCardPrefix, dependencyHoldCards } from "../app-server/thread-dependency-hold-cards";
import { StateDb } from "../state/state-db";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { measureSqliteWrites } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

/*
 * Rule (docs/thread-dependencies.md, "Holding a wait open"): while a wait
 * waits, each `marked_done` prerequisite whose latest hold says only the
 * operator can unblock it, and whose own thread cannot show that request, has
 * exactly one open "Waiting on you" card on the waiting thread, unless the
 * operator dismissed the card for that very hold. No other hold card for the
 * wait stays open. The card's Release wait marks the prerequisite done as the
 * operator. The workers here run on a peer that predates requests.
 *
 * The coordinator's `changed` hook syncs cards the way the desktop service
 * does, against the real to-do service and SQLite store.
 */

const BACKEND: AppServerBackendKind = "codex";
const WAITING = "parent";
const OLDER = { scope: "remote" as const, instanceId: "older-peer" };

let tempDir: string;
let db: StateDb;

beforeEach(() => {
  const temp = createTempStateDb("pwragent-hold-cards-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
});
afterEach(() => {
  db.close();
  removeTempStateDbDir(tempDir);
});

function createWorld(stateDb: StateDb) {
  let clock = 10_000;
  let ids = 0;
  const now = () => ++clock;
  const store = new MemoryThreadDependencyStore();
  const todos = new ThreadTodoService({ store: new ThreadTodoStore(stateDb), now, newId: () => `todo-${++ids}` });
  const coordinator: ThreadDependencyCoordinator = new ThreadDependencyCoordinator({
    store, now,
    readThread: async () => ({ turns: [], prs: [] }),
    submit: async () => ({ status: "started", turnId: `continuation-${++ids}` }),
    changed: async (dependency) => {
      if (!dependency.conditions.some((condition) => condition.when === "marked_done")) return;
      todos.syncDependencyHoldCards({
        backend: dependency.backend, threadId: dependency.threadId,
        dependencyPrefix: dependencyHoldCardPrefix(dependency.id),
        desired: dependencyHoldCards(dependency).map((card) => ({ ...card, cwd: "/repo" })),
      });
    },
  });
  todos.setRunners({
    mergePullRequest: async () => { throw new Error("not in this test"); },
    startThread: async () => { throw new Error("not in this test"); },
    markDependencyDone: async (request) => {
      await coordinator.manage({ action: "mark_done", backend: request.sourceBackend, threadId: request.sourceThreadId,
        dependencyId: request.dependencyId, conditionIndex: request.conditionIndex, note: "Marked done from its card" }, undefined, "operator");
      return { summary: "Wait released" };
    },
  });
  const register = async (workers: string[], mode: "all" | "any" = "all") => (await coordinator.manage({
    action: "create", backend: BACKEND, threadId: WAITING, mode, continuation: "Merge the workers' branches.",
    conditions: workers.map((worker) => ({ backend: BACKEND, threadId: worker, when: "marked_done" as const, title: `Worker ${worker}`, target: OLDER })),
  }, undefined, "agent:parent")).dependencies[0]!;
  const hold = async (dependencyId: string, conditionIndex: number, note: string, operator: boolean) => await coordinator.manage({
    action: "hold", backend: BACKEND, threadId: WAITING, dependencyId, conditionIndex, note,
    ...operator ? { blockedOn: "operator" as const } : {},
  }, undefined, "agent:worker");
  const markDone = async (dependencyId: string, conditionIndex: number) => await coordinator.manage({
    action: "mark_done", backend: BACKEND, threadId: WAITING, dependencyId, conditionIndex, note: "Finished",
  }, undefined, "agent:worker");
  // The peer settled the worker, and marks this owner's waits on it done.
  const settle = async (dependencyId: string, conditionIndex: number) => await coordinator.manage({
    action: "mark_done", backend: BACKEND, threadId: WAITING, dependencyId, conditionIndex, note: "Settled",
  }, undefined, "peer:older-peer");
  const holdCards = (status: ThreadTodo["status"] | "all" = "open") => new ThreadTodoStore(stateDb)
    .list({ status, backend: BACKEND, threadId: WAITING })
    .filter((todo) => todo.dependencyId?.startsWith("marked-done-hold:"));
  return { store, todos, coordinator, register, hold, markDone, settle, holdCards };
}

describe("Waiting on you cards", () => {
  it("raises one card on the waiting thread for a hold on the operator, and nothing for other holds", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1", "w2"]);
    await world.hold(wait.id, 1, "Waiting for the Windows run", false);
    expect(world.holdCards()).toEqual([]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review of c23096db8", true);
    await world.hold(wait.id, 0, "Waiting for an operator-started review of c23096db8", true);
    const [card] = world.holdCards();
    expect(world.holdCards()).toHaveLength(1);
    expect(card).toMatchObject({
      backend: BACKEND, threadId: WAITING, kind: "reminder", status: "open", cwd: "/repo",
      title: "Worker w1 is waiting on you",
      action: { type: "mark_dependency_done", dependencyId: wait.id, conditionIndex: 0 },
    });
    expect(card!.detail).toContain("Waiting for an operator-started review of c23096db8");
  });

  it("leaves the request to a prerequisite thread that shows it, and keeps it for one that cannot", async () => {
    const world = createWorld(db);
    const wait = (await world.coordinator.manage({
      action: "create", backend: BACKEND, threadId: WAITING, continuation: "Continue.",
      conditions: [
        { backend: BACKEND, threadId: "local", when: "marked_done" },
        { backend: BACKEND, threadId: "new", when: "marked_done", target: { scope: "remote", instanceId: "new-peer" } },
        { backend: BACKEND, threadId: "old", when: "marked_done", target: OLDER },
        { backend: BACKEND, threadId: "", when: "marked_done", subject: "Vendor reply" },
      ],
    }, undefined, "agent:parent")).dependencies[0]!;
    for (const index of [0, 1, 2, 3]) await world.hold(wait.id, index, "Decide", true);
    const held = world.store.active()[0]!;
    expect(dependencyHoldCards(held, (instanceId) => instanceId === "new-peer").map((card) => card.action.conditionIndex)).toEqual([2, 3]);
  });

  it("opens a card it withdrew when the prerequisite can no longer show the request, but not one the operator dismissed", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1"]);
    await world.hold(wait.id, 0, "Decide", true);
    const held = world.store.active()[0]!;
    const sync = (shownByPeer: boolean) => world.todos.syncDependencyHoldCards({ backend: BACKEND, threadId: WAITING,
      dependencyPrefix: dependencyHoldCardPrefix(wait.id), desired: dependencyHoldCards(held, () => shownByPeer) });
    sync(true);
    expect(world.holdCards()).toEqual([]);
    sync(false);
    expect(world.holdCards()).toHaveLength(1);
    world.todos.resolve({ id: world.holdCards()[0]!.id, status: "dismissed" });
    sync(true);
    sync(false);
    expect(world.holdCards()).toEqual([]);
  });

  it("withdraws the card when the hold is lifted, and raises a fresh one for a new hold on the operator", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1"]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    await world.hold(wait.id, 0, "Review running; waiting for findings", false);
    expect(world.holdCards()).toEqual([]);
    expect(world.holdCards("dismissed")).toEqual([expect.objectContaining({ result: "No longer waiting on you." })]);
    await world.hold(wait.id, 0, "Review found two issues; decide whether to fix them here", true);
    expect(world.holdCards().map((card) => card.detail?.split("\n")[0])).toEqual(["Review found two issues; decide whether to fix them here"]);
  });

  it.each([
    ["the worker marks it done", async (world: ReturnType<typeof createWorld>, id: string) => { await world.markDone(id, 0); }],
    ["the worker is settled", async (world: ReturnType<typeof createWorld>, id: string) => { await world.settle(id, 0); }],
    ["the wait is cancelled", async (world: ReturnType<typeof createWorld>, id: string) => {
      await world.coordinator.manage({ action: "cancel", backend: BACKEND, threadId: WAITING, dependencyId: id });
    }],
  ])("withdraws the card when %s", async (_label, end) => {
    const world = createWorld(db);
    const wait = await world.register(["w1", "w2"]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    expect(world.holdCards()).toHaveLength(1);
    await end(world, wait.id);
    expect(world.holdCards()).toEqual([]);
  });

  it("leaves a card the operator dismissed alone until the prerequisite holds on them again", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1"]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    world.todos.resolve({ id: world.holdCards()[0]!.id, status: "dismissed" });
    // An unrelated change to the wait syncs again.
    await world.coordinator.handleThreadEvent({ backend: BACKEND, threadId: "w1" }, { id: "w1:1", status: "completed" }, true);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    expect(world.holdCards()).toEqual([]);
    await world.hold(wait.id, 0, "Still waiting: the review was never started", true);
    expect(world.holdCards()).toHaveLength(1);
  });

  it("marks the held prerequisite done as the operator from the card, and the wait resumes its thread", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1"]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    const ran = await world.todos.runAction(world.holdCards()[0]!.id);
    expect(ran).toMatchObject({ status: "done", result: "Wait released" });
    const after = world.store.rows.get([...world.store.rows.keys()][0]!)!;
    expect(after.status).not.toBe("waiting");
    expect(after.evidence[0]).toMatchObject({ state: "satisfied", markedDoneBy: "operator" });
    expect(after.evidence[0]!.hold).toBeUndefined();
  });

  it("budgets a card: one commit to raise it, none while it stands, one to withdraw it", async () => {
    // Metrics instrument a connection when it opens.
    vi.stubEnv("PWRAGENT_DEV_SQLITE_WRITE_METRICS", "1");
    const temp = createTempStateDb("pwragent-hold-cards-budget-");
    const measured = StateDb.open(temp.dbPath);
    try {
      const world = createWorld(measured);
      const wait = await world.register(["w1", "w2"]);
      const { writes } = await measureSqliteWrites(async () => {
        await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
        await world.hold(wait.id, 1, "Waiting for the Windows run", false);
        for (let turn = 1; turn <= 5; turn++) {
          await world.coordinator.handleThreadEvent({ backend: BACKEND, threadId: "w1" }, { id: `w1:${turn}`, status: "completed" }, true);
        }
        await world.markDone(wait.id, 0);
      });
      expect(world.holdCards()).toEqual([]);
      expectSqliteWriteBudget({ scenario: "thread-dependency-hold-card", note: "The to-do side of one hold on the operator: raising its card, another prerequisite's hold and five turns that leave it standing, and withdrawing it on Mark Done. Holds are explicit agent calls, a handful per wait, so ~0 MB/day.", writes });
    } finally {
      measured.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("refuses an agent's edit to the card's action", async () => {
    const world = createWorld(db);
    const wait = await world.register(["w1"]);
    await world.hold(wait.id, 0, "Waiting for an operator-started review", true);
    expect(() => world.todos.update({ id: world.holdCards()[0]!.id, action: { prompt: "Start it yourself" } }))
      .toThrow("A Waiting on you card cannot be edited.");
  });

  // The SQLite store bounds this to a few runs; the examples above pin each transition.
  it("keeps one open card per prerequisite held on the operator, over holds, marks, settles, dismissals and runs", async () => {
    type Op =
      | { kind: "hold"; index: number; note: number; operator: boolean }
      | { kind: "markDone"; index: number }
      | { kind: "settle"; index: number }
      | { kind: "dismissCard" }
      | { kind: "runCard" };
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      { weight: 5, arbitrary: fc.record({ kind: fc.constant("hold" as const), index: fc.nat(2), note: fc.nat(2), operator: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("markDone" as const), index: fc.nat(2) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("settle" as const), index: fc.nat(2) }) },
      { weight: 1, arbitrary: fc.constant({ kind: "dismissCard" as const }) },
      { weight: 1, arbitrary: fc.constant({ kind: "runCard" as const }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 16, size: "max" }), async (ops) => {
      const temp = createTempStateDb("pwragent-hold-cards-model-");
      const stateDb = StateDb.open(temp.dbPath);
      try {
        const world = createWorld(stateDb);
        const workers = ["w1", "w2", "w3"];
        const wait = await world.register(workers);
        /** Holds whose card the operator dismissed: never raised again. */
        const dismissed = new Set<string>();
        for (const op of ops) {
          if (op.kind === "hold") {
            await world.hold(wait.id, op.index, `Reason ${op.note}`, op.operator).catch(() => undefined);
          } else if (op.kind === "markDone") {
            await world.markDone(wait.id, op.index).catch(() => undefined);
          } else if (op.kind === "settle") {
            await world.settle(wait.id, op.index).catch(() => undefined);
          } else {
            const [card] = world.holdCards();
            if (!card) continue;
            if (op.kind === "dismissCard") {
              world.todos.resolve({ id: card.id, status: "dismissed" });
              dismissed.add(card.dependencyId!);
            } else {
              await world.todos.runAction(card.id).catch(() => undefined);
            }
          }
          const current = world.store.rows.get([...world.store.rows.keys()][0]!)!;
          const expected = dependencyHoldCards(current).map((card) => card.dependencyId).filter((id) => !dismissed.has(id)).sort();
          expect(world.holdCards().map((card) => card.dependencyId).sort()).toEqual(expected);
        }
      } finally {
        stateDb.close();
        removeTempStateDbDir(temp.tempDir);
      }
    }), { numRuns: 5 });
  });
});
