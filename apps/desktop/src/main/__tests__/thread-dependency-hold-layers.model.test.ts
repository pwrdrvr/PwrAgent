import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import {
  threadDependencyOperatorHeldIndexes,
  type ThreadDependency,
  type ThreadDependencyCondition,
} from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { dependencyHoldCardPrefix, dependencyHoldCards } from "../app-server/thread-dependency-hold-cards";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/*
 * Promise (docs/thread-dependencies.md, "Holding a wait open"): while a plan
 * waits, every layer that shows a hold agrees with the holds its
 * prerequisites recorded.
 *
 * - The stored evidence shows each open prerequisite's newest hold, across
 *   Mark Done of others, Settle, turn ends and rolling re-registration.
 * - A hold never fires the plan; it fires exactly when both workers are done.
 * - The waiting thread's open Waiting on you cards are one per prerequisite
 *   held on the operator, unless the operator dismissed that very hold's card
 *   on that very wait.
 * - The navigation row mark (`operatorBlockedConsumers`, real SQL) names the
 *   waiting thread exactly while some prerequisite is held on the operator.
 *
 * Real coordinator, real SQLite dependency and to-do stores, and the card
 * sync the desktop service runs from the wait's change notification. The
 * plan pins a pacing thread's latest turn, so a registration after a new
 * pacing turn replaces the waiting wait, as a rolling orchestrator does.
 */

const CONSUMER = { backend: "codex" as const, threadId: "orchestrator" };
const WORKERS = ["w1", "w2"] as const;
type Worker = (typeof WORKERS)[number];
const PLAN = "Merge the workers' branches.";

type Op =
  | { kind: "register" }
  | { kind: "pace" }
  | { kind: "hold"; worker: Worker; operator: boolean; peer: boolean }
  | { kind: "markDone"; worker: Worker }
  | { kind: "settle"; worker: Worker }
  | { kind: "workerTurn"; worker: Worker }
  | { kind: "cancel" }
  | { kind: "dismissCard" }
  | { kind: "runCard" };

const workerArb = fc.constantFrom(...WORKERS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: "register" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "pace" as const }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("hold" as const), worker: workerArb, operator: fc.boolean(), peer: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("markDone" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("settle" as const), worker: workerArb }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("workerTurn" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cancel" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "dismissCard" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "runCard" as const }) },
);

type ModelHold = { note: string; operator: boolean };
/** One plan from its first registration until it fires or is cancelled. */
type Plan = { done: Set<Worker>; holds: Map<Worker, ModelHold> };

async function replay(ops: readonly Op[]): Promise<void> {
  const temp = createTempStateDb("pwragent-hold-layers-");
  const db = StateDb.open(temp.dbPath);
  try {
    let clock = 1_000_000;
    let ids = 0;
    const now = () => ++clock;
    const store = new ThreadDependencyStore(db.raw);
    const todoStore = new ThreadTodoStore(db);
    const todos = new ThreadTodoService({ store: todoStore, now, newId: () => `todo-${++ids}` });
    const pace: AppServerThreadTurnMetadata[] = [];
    // A worker briefed only by its handoff prompt is never told: the owner
    // tells a thread only after one of its turns completes.
    const finishedTurn = new Set<string>();
    const coordinator: ThreadDependencyCoordinator = new ThreadDependencyCoordinator({
      store, now,
      readThread: async (target) => target.threadId === "pace" ? { turns: pace.map((turn) => ({ ...turn })), prs: [] } : { turns: [], prs: [] },
      submit: async () => ({ status: "started", turnId: `continuation-${++ids}` }),
      // The desktop service's card sync, on every change of a marked_done wait.
      changed: async (dependency) => {
        if (!dependency.conditions.some((condition) => condition.when === "marked_done")) return;
        todos.syncDependencyHoldCards({
          backend: dependency.backend, threadId: dependency.threadId,
          dependencyPrefix: dependencyHoldCardPrefix(dependency.id),
          desired: dependencyHoldCards(dependency).map((card) => ({ ...card, cwd: "/repo" })),
        });
      },
      notifyPrerequisite: async (target) => finishedTurn.has(target.threadId) ? "told" : "busy",
    });
    todos.setRunners({
      mergePullRequest: async () => { throw new Error("not modeled"); },
      startThread: async () => { throw new Error("not modeled"); },
      markDependencyDone: async (request) => {
        await coordinator.manage({ action: "mark_done", backend: request.sourceBackend, threadId: request.sourceThreadId,
          dependencyId: request.dependencyId, conditionIndex: request.conditionIndex, note: "Marked done from its card" }, undefined, "operator");
        return { summary: "Marked done" };
      },
    });

    let plan: Plan | undefined;
    let holds = 0;
    /** Card ids (`dependencyId`) the operator dismissed. */
    const dismissed = new Set<string>();
    const waiting = () => store.active().filter((item) => item.status === "waiting" && item.threadId === CONSUMER.threadId);
    const evidence = (item: ThreadDependency, condition: ThreadDependencyCondition) =>
      item.evidence.find((entry) => JSON.stringify(entry.condition) === JSON.stringify(condition));
    const workerIndex = (item: ThreadDependency, worker: Worker) =>
      item.conditions.findIndex((condition) => condition.when === "marked_done" && condition.threadId === worker);
    const openCards = () => todoStore.list({ status: "open", backend: CONSUMER.backend, threadId: CONSUMER.threadId })
      .filter((todo) => todo.dependencyId?.startsWith("marked-done-hold:"));
    /** The model's view of a worker becoming done; the plan fires once both are. */
    const markModelDone = (worker: Worker) => {
      if (!plan) return;
      plan.done.add(worker);
      plan.holds.delete(worker);
      if (WORKERS.every((each) => plan!.done.has(each))) plan = undefined;
    };

    const check = (label: string) => {
      const active = waiting();
      // One plan, so at most one waiting wait; replacements supersede.
      expect(active.length, `${label}: waiting waits`).toBeLessThanOrEqual(1);
      const wait = active[0];
      // A hold never fires the plan: it waits exactly while the model's plan does.
      expect(wait !== undefined, `${label}: plan is waiting`).toBe(plan !== undefined);
      const shown = wait ? Object.fromEntries(WORKERS.map((worker) => {
        const entry = evidence(wait, wait.conditions[workerIndex(wait, worker)]!);
        return [worker, entry?.state === "satisfied" ? "done"
          : entry?.hold ? { note: entry.hold.note, operator: entry.hold.blockedOn === "operator" } : "open"];
      })) : {};
      const expected = plan ? Object.fromEntries(WORKERS.map((worker) =>
        [worker, plan!.done.has(worker) ? "done" : plan!.holds.get(worker) ?? "open"])) : {};
      const heldOnOperator = wait ? threadDependencyOperatorHeldIndexes(wait).length > 0 : false;
      const wantedCards = wait ? dependencyHoldCards(wait).map((card) => card.dependencyId).filter((id) => !dismissed.has(id)).sort() : [];
      expect({
        label,
        evidence: shown,
        cards: openCards().map((todo) => todo.dependencyId).sort(),
        rowMarked: store.operatorBlockedConsumers().some((row) => row.threadId === CONSUMER.threadId),
      }).toEqual({
        label,
        evidence: expected,
        cards: wantedCards,
        rowMarked: heldOnOperator,
      });
      // The shared rule and the model agree on who blocks on the operator.
      expect(heldOnOperator, `${label}: rule vs model`).toBe(plan ? [...plan.holds.values()].some((hold) => hold.operator) : false);
    };

    for (const [step, op] of ops.entries()) {
      const label = `${step} ${JSON.stringify(op)}`;
      const wait = waiting()[0];
      if (op.kind === "register") {
        const pin = pace.at(-1);
        if (!pin) continue;
        await coordinator.manage({
          action: "create", ...CONSUMER, mode: "all", continuation: PLAN,
          conditions: [
            { backend: "codex", threadId: "pace", when: "turn_completed", turnId: pin.id },
            ...WORKERS.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const })),
          ],
        }, undefined, "agent:codex:orchestrator");
        // A replacement or a reused wait keeps the plan; otherwise a new one starts.
        if (!plan && waiting().length) plan = { done: new Set(), holds: new Map() };
      } else if (op.kind === "pace") {
        const turn = { id: `pace:${pace.length + 1}`, status: "completed" as const };
        pace.push(turn);
        await coordinator.handleThreadEvent({ backend: "codex", threadId: "pace" }, turn, true);
      } else if (op.kind === "hold") {
        if (!wait || !plan) continue;
        const note = `Reason ${++holds}`;
        const accepted = await coordinator.manage({
          action: "hold", ...CONSUMER, dependencyId: wait.id, conditionIndex: workerIndex(wait, op.worker), note,
          ...op.operator ? { blockedOn: "operator" as const } : {},
        }, undefined, op.peer ? "peer:lab" : `agent:codex:${op.worker}`).then(() => true, () => false);
        expect(accepted, `${label}: hold accepted only on an open prerequisite`).toBe(!plan.done.has(op.worker));
        if (accepted) plan.holds.set(op.worker, { note, operator: op.operator });
      } else if (op.kind === "markDone") {
        if (!wait || !plan || plan.done.has(op.worker)) continue;
        await coordinator.manage({ action: "mark_done", ...CONSUMER, dependencyId: wait.id, conditionIndex: workerIndex(wait, op.worker),
          note: "Finished" }, undefined, `agent:codex:${op.worker}`);
        markModelDone(op.worker);
      } else if (op.kind === "settle") {
        await coordinator.markSettledPrerequisitesDone([{ backend: "codex", threadId: op.worker }]);
        if (plan && !plan.done.has(op.worker)) markModelDone(op.worker);
      } else if (op.kind === "workerTurn") {
        finishedTurn.add(op.worker);
        await coordinator.handleThreadEvent({ backend: "codex", threadId: op.worker }, { id: `${op.worker}:${step}`, status: "completed" }, true);
      } else if (op.kind === "cancel") {
        if (!wait) continue;
        await coordinator.manage({ action: "cancel", ...CONSUMER, dependencyId: wait.id });
        plan = undefined;
      } else {
        const card = openCards()[0];
        if (!card) continue;
        if (op.kind === "dismissCard") {
          todos.resolve({ id: card.id, status: "dismissed" });
          dismissed.add(card.dependencyId!);
        } else {
          const action = card.action?.type === "mark_dependency_done" ? card.action : undefined;
          const worker = action && wait ? wait.conditions[action.conditionIndex]?.threadId as Worker | undefined : undefined;
          const ran = await todos.runAction(card.id);
          expect(ran.status, `${label}: Mark done from the card`).toBe("done");
          if (worker) markModelDone(worker);
        }
      }
      check(label);
    }
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}

describe("marked_done holds across layers", () => {
  // A child briefed by its handoff prompt holds on the operator, and the
  // orchestrator re-registers on a later turn. Before #5417's review fix the
  // replacement dropped the hold: card, row mark and reason all vanished.
  it("keeps the hold, its card and the row mark through a rolling re-registration", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "hold", worker: "w1", operator: true, peer: false },
      { kind: "pace" }, { kind: "register" },
    ]);
  });

  it("clears the row mark and the card when the operator marks done from the card", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "hold", worker: "w2", operator: true, peer: true }, { kind: "runCard" },
    ]);
  });

  it("agrees across evidence, cards and the row mark", async () => {
    // A real state database per run: five in CI. The audit searched 2,000 runs locally (about 30 s).
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 24, size: "max" }), replay), { numRuns: 5 });
  });
});
