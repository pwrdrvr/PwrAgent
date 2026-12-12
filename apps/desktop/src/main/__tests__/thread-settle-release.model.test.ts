import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadDependency, ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { stopSettledThreadWakes, type ThreadPendingWakeReaders, type ThreadPendingWakeStoppers } from "../app-server/thread-pending-wakes";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/**
 * Model test over the real dependency store, coordinator, Waiting for
 * projection and Settle's stop path, in the order the owner releases a
 * settled tray: each thread's own wakes stop, then every condition naming
 * one of them is decided.
 *
 * The promises: a settled thread's plain waits end without a turn; a wait
 * that holds its merge stays (the operator's guard); a wait on a settled
 * thread to be marked done is met; a CI wait on a settled thread with no PR
 * known fails, which ends an all-of wait; nothing else changes. Mark Done
 * and registration behave as before.
 */

const THREADS = ["a", "b", "c"] as const;
type ThreadName = typeof THREADS[number];

type Command =
  | { kind: "register"; consumer: ThreadName; prerequisite: ThreadName; when: "marked_done" | "ci_passed"; holdMerge: boolean; second?: ThreadName }
  | { kind: "settle"; threads: ThreadName[] }
  | { kind: "markDone"; pick: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("register" as const),
    consumer: fc.constantFrom(...THREADS),
    prerequisite: fc.constantFrom(...THREADS),
    when: fc.constantFrom("marked_done" as const, "ci_passed" as const),
    holdMerge: fc.boolean(),
    second: fc.option(fc.constantFrom(...THREADS), { nil: undefined }),
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("settle" as const), threads: fc.subarray([...THREADS], { minLength: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("markDone" as const), pick: fc.nat(20) }) },
);

type ModelWait = {
  id: string;
  consumer: ThreadName;
  holdMerge: boolean;
  conditions: Array<{ thread: ThreadName; when: "marked_done" | "ci_passed"; met: boolean; failed?: boolean }>;
  status: "waiting" | "cancelled" | "delivered";
};

let db: StateDb;
let tempDir: string;

beforeEach(() => {
  const temp = createTempStateDb("pwragent-settle-release-model-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
});

afterEach(() => { db.close(); removeTempStateDbDir(tempDir); });

let runs = 0;

async function replay(commands: Command[]): Promise<void> {
  // Each replay gets its own thread ids in the shared fixture database.
  const run = ++runs;
  const id = (name: ThreadName) => `${name}-${run}`;
  const store = new ThreadDependencyStore(db.raw);
  const submit = vi.fn(async () => ({ status: "started" as const, turnId: "turn" }));
  const coordinator = new ThreadDependencyCoordinator({
    store, submit, changed: async () => undefined, now: () => 1_000,
    readThread: async () => ({ turns: [], prs: [] }),
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
  });
  const empty = async () => [];
  const readers: ThreadPendingWakeReaders = {
    prWatches: empty, prWatchHistory: empty, autoFix: empty,
    dependencies: async (thread, endedLimit) => store.listPendingWakes(thread.backend, thread.threadId, endedLimit),
    scheduledActions: () => ({ actions: [] }), monitors: () => [], monitorWakesTripped: () => false,
    recentSubAgents: empty, backendTasks: empty, backendWakes: () => [], hold: async () => undefined, heldEntries: () => [],
  };
  const stoppers: ThreadPendingWakeStoppers = {
    cancelPrWatch: async () => ({ ok: true as const }),
    cancelDependency: async (thread, dependencyId) => {
      await coordinator.manage({ action: "cancel", backend: thread.backend, threadId: thread.threadId, dependencyId });
    },
    stopMonitor: async () => undefined, cancelScheduledAction: async () => undefined,
    stopBackendTask: async () => undefined, discardHeldMessage: async () => undefined,
  };
  const model: ModelWait[] = [];
  const deliverIfMet = (wait: ModelWait) => {
    if (wait.status === "waiting" && (wait.conditions.every((condition) => condition.met)
      || wait.conditions.some((condition) => condition.failed))) wait.status = "delivered";
  };

  const check = (label: string) => {
    const actual = model.map((wait) => {
      const stored = store.get("codex", id(wait.consumer), wait.id)!;
      return { id: wait.id, status: stored.status === "ready" ? "waiting" : stored.status,
        met: wait.conditions.map((condition) => stored.evidence.some((entry) => entry.state === "satisfied"
          && entry.condition.threadId === id(condition.thread) && entry.condition.when === condition.when)),
        failed: wait.conditions.map((condition) => stored.evidence.some((entry) => entry.state === "failed"
          && entry.condition.threadId === id(condition.thread) && entry.condition.when === condition.when)) };
    });
    const expected = model.map((wait) => ({ id: wait.id, status: wait.status,
      // A cancelled wait keeps the evidence it had; only live waits are compared.
      met: wait.status === "cancelled" ? actual.find((entry) => entry.id === wait.id)!.met : wait.conditions.map((condition) => condition.met),
      failed: wait.status === "cancelled" ? actual.find((entry) => entry.id === wait.id)!.failed
        : wait.conditions.map((condition) => condition.failed === true) }));
    expect({ label, waits: actual }).toEqual({ label, waits: expected });
    // The merge guard holds exactly while a hold wait is still waiting.
    const mine = new Set(THREADS.map(id));
    const held = store.active().filter((item) => mine.has(item.threadId) && item.holdMerge
      && (item.status === "waiting" || item.status === "ready")).map((item) => item.id).sort();
    expect({ label, held }).toEqual({ label, held: model.filter((wait) => wait.holdMerge && wait.status === "waiting").map((wait) => wait.id).sort() });
  };

  for (const [step, cmd] of commands.entries()) {
    if (cmd.kind === "register") {
      const targets = [cmd.prerequisite, ...cmd.second && cmd.second !== cmd.prerequisite ? [cmd.second] : []];
      // A thread waiting on itself is a self-report; this model covers waits between threads.
      if (targets.includes(cmd.consumer)) continue;
      const conditions: ThreadDependencyCondition[] = targets.map((thread) => ({ backend: "codex", threadId: id(thread), when: cmd.when }));
      let listed: ThreadDependency[];
      try {
        // The response lists the thread's waits; the new one is the one the model lacks.
        ({ dependencies: listed } = await coordinator.manage({
          action: "create", backend: "codex", threadId: id(cmd.consumer), conditions, continuation: "Continue.",
          ...cmd.holdMerge ? { holdMerge: true } : {},
        }));
      } catch {
        // A cycle or the per-thread limit: the store refused it.
        continue;
      }
      // A duplicate registration answers with the existing wait.
      const created = listed.find((item) => item.status === "waiting" && !model.some((wait) => wait.id === item.id));
      if (!created) continue;
      model.push({ id: created.id, consumer: cmd.consumer, holdMerge: cmd.holdMerge, status: "waiting",
        conditions: targets.map((thread) => ({ thread, when: cmd.when, met: false })) });
    } else if (cmd.kind === "settle") {
      for (const thread of cmd.threads) {
        await stopSettledThreadWakes(readers, stoppers, { backend: "codex", threadId: id(thread) });
      }
      await coordinator.markSettledPrerequisitesDone(cmd.threads.map((thread) => ({ backend: "codex", threadId: id(thread) })));
      for (const wait of model) {
        if (wait.status === "waiting" && cmd.threads.includes(wait.consumer) && !wait.holdMerge) wait.status = "cancelled";
      }
      for (const wait of model) {
        if (wait.status !== "waiting") continue;
        for (const condition of wait.conditions) {
          if (!cmd.threads.includes(condition.thread) || condition.met || condition.failed) continue;
          // No PR is known in this model, so a settled thread's CI can never pass.
          if (condition.when === "marked_done") condition.met = true;
          else condition.failed = true;
        }
        deliverIfMet(wait);
      }
    } else {
      const live = model.filter((wait) => wait.status === "waiting" && wait.conditions.some((condition) => condition.when === "marked_done" && !condition.met));
      const wait = live[cmd.pick % Math.max(live.length, 1)];
      if (!wait) continue;
      await coordinator.manage({ action: "mark_done", backend: "codex", threadId: id(wait.consumer), dependencyId: wait.id });
      wait.conditions.find((condition) => condition.when === "marked_done" && !condition.met)!.met = true;
      deliverIfMet(wait);
    }
    check(`${step}: ${cmd.kind}`);
  }
}

it("keeps a held merge held when its thread is settled", () => replay([
  { kind: "register", consumer: "a", prerequisite: "b", when: "ci_passed", holdMerge: true },
  { kind: "settle", threads: ["a"] },
]));

it("agrees with the model through registrations, Settles and Mark Done", async () => {
  // Searched with 2,000 runs locally; CI keeps the heavy-fixture budget.
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 16, size: "max" }), replay), { numRuns: 5 });
});
