import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadDependency, ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/*
 * A rolling orchestrator re-registers the same plan as a pacing thread takes
 * new turns, and the store replaces the older wait (docs/thread-dependencies.md,
 * "Persistence and admission"). Two promises must survive that replacement:
 *
 * - Mark Done is final. A worker that marked its prerequisite done on the
 *   older wait is not asked to again, and the plan does not stall on it.
 * - A worker is told about the plan once. Replacing the wait is the same
 *   plan, not a new one, so it is not told again.
 * - A worker's latest hold, saying why its prerequisite is still open,
 *   follows the plan into the replacement, whether or not it was told.
 *
 * The model runs the real coordinator over the real SQLite store, so dedupe
 * and supersession are the store's own. Workers w1 and w2 are `marked_done`
 * prerequisites; `pace` is the thread whose turns the plan pins.
 */

const CONSUMER = { backend: "codex" as const, threadId: "orchestrator" };
const WORKERS = ["w1", "w2"] as const;
type Worker = (typeof WORKERS)[number];
const PLAN = "Merge the workers' branches.";

type Op =
  | { kind: "register" }
  | { kind: "pace" }
  | { kind: "start"; worker: Worker }
  | { kind: "end"; worker: Worker; status: "completed" | "interrupted" }
  | { kind: "markDone"; worker: Worker }
  | { kind: "hold"; worker: Worker; operator: boolean }
  | { kind: "settle"; worker: Worker }
  | { kind: "cool" };

const workerArb = fc.constantFrom(...WORKERS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: "register" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "pace" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("start" as const), worker: workerArb }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("end" as const), worker: workerArb, status: fc.constantFrom("completed" as const, "completed" as const, "interrupted" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("markDone" as const), worker: workerArb }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("hold" as const), worker: workerArb, operator: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("settle" as const), worker: workerArb }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cool" as const }) },
);

type ThreadModel = { turns: AppServerThreadTurnMetadata[]; warm: boolean };

async function replay(ops: readonly Op[]): Promise<void> {
  const temp = createTempStateDb("pwragent-rolling-notice-");
  const db = StateDb.open(temp.dbPath);
  try {
    const store = new ThreadDependencyStore(db.raw);
    const threads = new Map<string, ThreadModel>(["pace", ...WORKERS].map((id) => [id, { turns: [], warm: false }]));
    const working = (id: string) => threads.get(id)!.turns.at(-1)?.status === "in_progress";
    /** Notices as `dependencyId thread`, in order. */
    const told: string[] = [];
    // Distinct, ordered hold times, so "newest hold" is well defined.
    let clock = 1_000_000;
    let holds = 0;
    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: () => ++clock,
      readThread: async (target) => {
        const thread = threads.get(target.threadId);
        if (!thread) return { turns: [], prs: [] };
        const active = thread.turns.at(-1)?.status === "in_progress" ? thread.turns.at(-1)!.id : undefined;
        return { turns: thread.turns.map((turn) => ({ ...turn })), prs: [], ...active ? { activeTurnId: active } : {} };
      },
      submit: async () => ({ status: "started", turnId: "continuation" }),
      changed: async () => {},
      notifyPrerequisite: async (target, waits, { justEnded }) => {
        const thread = threads.get(target.threadId)!;
        if (working(target.threadId) || thread.turns.at(-1)?.status !== "completed" || !(justEnded || thread.warm)) return "busy";
        for (const wait of waits) told.push(`${wait.dependencyId} ${target.threadId}`);
        thread.turns.push({ id: `${target.threadId}:${thread.turns.length + 1}`, status: "in_progress" });
        return "told";
      },
    });

    const rows = () => store.list(CONSUMER.backend, CONSUMER.threadId);
    /** The first wait of a plan, following `supersededBy` back from a replacement. */
    const root = (id: string): string => {
      const parent = rows().find((row) => row.supersededBy === id);
      return parent ? root(parent.id) : id;
    };
    const ancestors = (id: string): ThreadDependency[] => {
      const parent = rows().find((row) => row.supersededBy === id);
      return parent ? [parent, ...ancestors(parent.id)] : [];
    };
    const evidence = (item: ThreadDependency, condition: ThreadDependencyCondition) =>
      item.evidence.find((entry) => JSON.stringify(entry.condition) === JSON.stringify(condition));

    const check = (label: string) => {
      // Told once per plan: a replacement does not tell a worker again.
      const perPlan = told.map((entry) => {
        const [id, thread] = entry.split(" ");
        return `${root(id!)} ${thread}`;
      });
      expect(new Set(perPlan).size, `${label}: told twice about one plan: ${perPlan.join(", ")}`).toBe(perPlan.length);
      for (const item of store.active()) {
        if (item.status !== "waiting") continue;
        for (const condition of item.conditions) {
          if (condition.when !== "marked_done") continue;
          // Mark Done is final across a replacement.
          const marked = ancestors(item.id).some((older) => evidence(older, condition)?.state === "satisfied");
          if (marked) {
            expect(evidence(item, condition)?.state, `${label}: ${condition.threadId}'s Mark Done on an older wait was lost by ${item.id}`)
              .toBe("satisfied");
            continue;
          }
          // Mark Done, Settle and archive replace the waiting evidence, so
          // the hold ends with it (docs/thread-dependencies.md, holds), even
          // one an older wait in the chain still shows.
          if (evidence(item, condition)?.state === "satisfied") {
            expect(evidence(item, condition)?.hold, `${label}: ${condition.threadId}'s decided prerequisite kept a hold on ${item.id}`)
              .toBeUndefined();
            continue;
          }
          // The newest hold anywhere in the plan's chain is the one it shows.
          const newest = [item, ...ancestors(item.id)].map((wait) => evidence(wait, condition)?.hold)
            .reduce((best, hold) => hold && (!best || hold.heldAt > best.heldAt) ? hold : best, undefined);
          expect(evidence(item, condition)?.hold, `${label}: ${condition.threadId}'s hold was lost by ${item.id}`).toEqual(newest);
        }
      }
    };

    for (const [step, op] of ops.entries()) {
      const label = `${step} ${JSON.stringify(op)}`;
      if (op.kind === "register") {
        const pace = threads.get("pace")!.turns.at(-1);
        if (!pace) continue;
        await coordinator.manage({
          action: "create", ...CONSUMER, mode: "all", continuation: PLAN,
          conditions: [
            { backend: "codex", threadId: "pace", when: "turn_completed", turnId: pace.id },
            ...WORKERS.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const })),
          ],
        }, undefined, "agent:codex:orchestrator").catch(() => undefined);
      } else if (op.kind === "pace") {
        const pace = threads.get("pace")!;
        const turn = { id: `pace:${pace.turns.length + 1}`, status: "completed" as const };
        pace.turns.push(turn);
        await coordinator.handleThreadEvent({ backend: "codex", threadId: "pace" }, turn, true);
      } else if (op.kind === "start") {
        if (working(op.worker)) continue;
        const thread = threads.get(op.worker)!;
        thread.turns.push({ id: `${op.worker}:${thread.turns.length + 1}`, status: "in_progress" });
      } else if (op.kind === "end") {
        const thread = threads.get(op.worker)!;
        const turn = thread.turns.at(-1);
        if (!turn || turn.status !== "in_progress") continue;
        turn.status = op.status;
        thread.warm = true;
        await coordinator.handleThreadEvent({ backend: "codex", threadId: op.worker }, { ...turn }, true);
      } else if (op.kind === "markDone") {
        const wait = store.active().filter((item) => item.status === "waiting").at(-1);
        if (!wait) continue;
        const conditionIndex = wait.conditions.findIndex((condition) => condition.when === "marked_done" && condition.threadId === op.worker);
        await coordinator.manage({ action: "mark_done", ...CONSUMER, dependencyId: wait.id, conditionIndex, note: "Done", brief: true },
          undefined, `agent:codex:${op.worker}`).catch(() => undefined);
      } else if (op.kind === "hold") {
        const wait = store.active().filter((item) => item.status === "waiting").at(-1);
        if (!wait) continue;
        const conditionIndex = wait.conditions.findIndex((condition) => condition.when === "marked_done" && condition.threadId === op.worker);
        await coordinator.manage({ action: "hold", ...CONSUMER, dependencyId: wait.id, conditionIndex, note: `Reason ${++holds}`,
          ...op.operator ? { blockedOn: "operator" as const } : {}, brief: true }, undefined, `agent:codex:${op.worker}`).catch(() => undefined);
      } else if (op.kind === "settle") {
        await coordinator.markSettledPrerequisitesDone([{ backend: "codex", threadId: op.worker }]);
      } else {
        for (const thread of threads.values()) thread.warm = false;
      }
      check(label);
    }
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}

describe("rolling re-registration of a marked_done plan", () => {
  // Shrunk counterexample: w1 was told about the plan, the plan was
  // re-registered on a later pacing turn, and w1 was told again.
  it("does not tell a worker again about a plan re-registered on a later turn", async () => {
    await replay([
      { kind: "pace" }, { kind: "start", worker: "w1" }, { kind: "register" }, { kind: "pace" },
      { kind: "end", worker: "w1", status: "completed" }, { kind: "register" }, { kind: "end", worker: "w1", status: "completed" },
    ]);
  });

  // w1 marked done on the older wait; its replacement asked for it again and
  // the plan stalled on a judgement already made.
  it("keeps a worker's Mark Done when the plan is re-registered on a later turn", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "markDone", worker: "w1" }, { kind: "pace" }, { kind: "register" },
    ]);
  });

  // w1 was never told (its handoff prompt briefed it) and held the plan on
  // the operator; the re-registration dropped the hold, so its card and
  // Attention mark vanished while w1 still waited.
  it("keeps a worker's hold when the plan is re-registered on a later turn", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "hold", worker: "w1", operator: true }, { kind: "pace" }, { kind: "register" },
    ]);
  });

  // Shrunk counterexample (model fix): w1 held the plan, a re-registration
  // carried the hold into the replacement, and Settle then ended the hold
  // with the waiting evidence. The model compared the replacement against
  // the hold the replaced wait still showed.
  it("ends a carried hold when its worker is settled after the plan is re-registered", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "hold", worker: "w1", operator: false }, { kind: "pace" }, { kind: "register" },
      { kind: "settle", worker: "w1" },
    ]);
  });

  // The same rule for Mark Done on the replacement.
  it("ends a carried hold when its worker marks the replacement done", async () => {
    await replay([
      { kind: "pace" }, { kind: "register" }, { kind: "hold", worker: "w1", operator: true }, { kind: "pace" }, { kind: "register" },
      { kind: "markDone", worker: "w1" },
    ]);
  });

  it("keeps Mark Done and the notice record when a newer registration replaces the wait", async () => {
    // A real state database per run: five in CI. The audit searched 300 runs locally.
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 24, size: "max" }), replay), { numRuns: 5 });
  });
});
