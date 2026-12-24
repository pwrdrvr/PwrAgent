import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDispatchReceipt, FactoryPeerDispatchResponse } from "@pwragent/shared/factory-dispatch";
import {
  createFactoryDispatchOwner,
  type FactoryDispatchOwnerPorts,
  type FactoryDispatchReceiptStore,
} from "../factory-dispatch-owner";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 100);
const REPO = "github.com/pwrdrvr/pwragent";

function memoryReceipts(): FactoryDispatchReceiptStore {
  const rows = new Map<string, FactoryDispatchReceipt>();
  const id = (coordinatorId: string, dispatchKey: string) => `${coordinatorId} ${dispatchKey}`;
  return {
    read: (coordinatorId, dispatchKey) => rows.get(id(coordinatorId, dispatchKey)),
    findWorkItem: (repositoryKey, workItemKey) => [...rows.values()]
      .filter((row) => row.state === "thread" && row.repositoryKey === repositoryKey && row.workItemKey === workItemKey)
      .sort((left, right) => right.updatedAt - left.updatedAt)[0],
    insert(receipt) {
      const key = id(receipt.coordinatorId, receipt.dispatchKey);
      if (rows.has(key)) return false;
      rows.set(key, receipt);
      return true;
    },
    advance(from, next) {
      const key = id(next.coordinatorId, next.dispatchKey);
      if (rows.get(key)?.state !== from) return false;
      rows.set(key, next);
      return true;
    },
  };
}

type Turn = { threadId: string; coordinatorId: string; dispatchKey: string; action: string };

/** One owner machine. `restart` keeps the disk and the threads, and drops everything in memory. */
function makeOwner() {
  const store = memoryReceipts();
  const turns: Turn[] = [];
  const threads = new Map<string, { live: boolean }>();
  let clock = 0;
  let next = 0;
  let generation = 0;
  let caller = "";
  const faults: Array<"create_fails" | "turn_fails" | "crash_after_create" | "crash_before_turn"> = [];

  const build = () => {
    const mine = ++generation;
    // A process that crashed runs no further code, so its pending calls never settle.
    const alive = async () => {
      await Promise.resolve();
      if (mine !== generation) await new Promise<never>(() => undefined);
    };
    const ports: FactoryDispatchOwnerPorts = {
      store,
      authorize: async () => { await alive(); return undefined; },
      async createThread() {
        await alive();
        if (faults[0] === "create_fails") { faults.shift(); throw new Error("No worktree."); }
        const threadId = `thread-${++next}`;
        threads.set(threadId, { live: true });
        if (faults[0] === "crash_after_create") { faults.shift(); owner = build(); }
        await alive();
        return { backend: "codex", threadId, worktreePath: `/worktrees/${threadId}` };
      },
      async startTurn(request, thread) {
        if (faults[0] === "crash_before_turn") { faults.shift(); owner = build(); }
        await alive();
        if (faults[0] === "turn_fails") { faults.shift(); throw new Error("The thread is busy."); }
        turns.push({
          threadId: thread.threadId, coordinatorId: caller, dispatchKey: request.dispatchKey, action: request.action,
        });
      },
      threadIsLive: async (thread) => { await alive(); return threads.get(thread.threadId)?.live ?? false; },
      now: () => ++clock,
    };
    return createFactoryDispatchOwner(ports);
  };
  let owner = build();

  /** Undefined when the owner crashed before it answered. */
  async function call(
    coordinatorId: string,
    request: Parameters<ReturnType<typeof build>["handle"]>[1],
  ): Promise<FactoryPeerDispatchResponse | undefined> {
    caller = coordinatorId;
    const lost = new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)));
    return await Promise.race([owner.handle(coordinatorId, request), lost]);
  }
  return { call, faults, threads, turns, restart: () => { owner = build(); } };
}

const start = (dispatchKey: string, action = "dispatch_builder", extra: Record<string, unknown> = {}) => ({
  operation: "start" as const, dispatchKey, repositoryKey: REPO, workItemKey: "linear:item-1", action,
  refineryEpoch: 1, backend: "codex" as const, workMode: "worktree" as const, prompt: "Do the work.", ...extra,
});

type Step =
  | { kind: "start"; coordinator: string; key: string; action: string }
  | { kind: "settle"; coordinator: string; key: string }
  | { kind: "fault"; fault: ReturnType<typeof makeOwner>["faults"][number] }
  | { kind: "restart" }
  | { kind: "archive" };

const coordinator = fc.constantFrom("m4", "m5");
const key = fc.constantFrom("k1", "k2", "k3");
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("start" as const), coordinator, key, action: fc.constantFrom("dispatch_builder", "dispatch_repair"),
  }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("settle" as const), coordinator, key }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("fault" as const),
    fault: fc.constantFrom("create_fails" as const, "turn_fails" as const, "crash_after_create" as const, "crash_before_turn" as const),
  }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "restart" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "archive" }) },
);

describe("Factory dispatch owner", () => {
  it("runs a key at most once, and never after it said the key did not start", async () => {
    await fc.assert(fc.asyncProperty(fc.array(arbStep, { maxLength: 14 }), async (steps) => {
      const owner = makeOwner();
      const closed = new Map<string, number>();
      const turnsFor = (id: string) => owner.turns.filter((turn) => `${turn.coordinatorId} ${turn.dispatchKey}` === id).length;
      for (const step of steps) {
        if (step.kind === "fault") owner.faults.splice(0, owner.faults.length, step.fault);
        else if (step.kind === "restart") owner.restart();
        else if (step.kind === "archive") owner.threads.forEach((thread) => { thread.live = false; });
        else {
          const id = `${step.coordinator} ${step.key}`;
          const answer = await owner.call(step.coordinator, step.kind === "start"
            ? start(step.key, step.action)
            : { operation: "settle", dispatchKey: step.key });
          if (answer?.status === "not_started") {
            // The coordinator now starts the step elsewhere, so an earlier turn would be a duplicate.
            expect(turnsFor(id)).toBe(0);
            closed.set(id, 0);
          }
          if (answer?.status === "started") expect(owner.threads.has(answer.threadId)).toBe(true);
        }
        for (const [id, count] of closed) expect(turnsFor(id)).toBe(count);
      }
      const ids = owner.turns.map((turn) => `${turn.coordinatorId} ${turn.dispatchKey}`);
      expect(new Set(ids).size).toBe(ids.length);
    }), { numRuns: PROP_RUNS });
  });

  it("gives one item one live thread, whichever coordinators ask at the same time", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.record({
        coordinator, key: fc.stringMatching(/^k[0-9]$/), action: fc.constantFrom("dispatch_builder", "dispatch_repair"),
      }), { minLength: 1, maxLength: 5, selector: (entry) => `${entry.coordinator} ${entry.key}` }),
      async (requests) => {
        const owner = makeOwner();
        const answers = await Promise.all(requests.map(async (request) =>
          await owner.call(request.coordinator, start(request.key, request.action))));
        const threads = new Set(answers.map((answer) => answer?.status === "started" ? answer.threadId : answer?.status));
        expect([...threads]).toEqual(["thread-1"]);
        expect(owner.threads.size).toBe(1);
      },
    ), { numRuns: PROP_RUNS });
  });

  it("answers a second coordinator's repeat of the same step without running it again", async () => {
    const owner = makeOwner();
    await owner.call("m4", start("k1"));
    expect(await owner.call("m5", start("k9"))).toMatchObject({ status: "started", threadId: "thread-1", alreadyStarted: true });
    expect(owner.turns).toHaveLength(1);
    // The next step belongs in the same thread.
    expect(await owner.call("m5", start("k10", "dispatch_repair"))).toMatchObject({ status: "started", threadId: "thread-1" });
    expect(owner.turns).toHaveLength(2);
  });

  it.each([
    ["finds the thread itself", {}],
    ["is told only the thread", { existingThread: { backend: "codex", threadId: "thread-1" } }],
  ])("keeps the worktree through every handover when it %s", async (_case, extra) => {
    const owner = makeOwner();
    await owner.call("m4", start("k1"));
    const kept = { status: "started", threadId: "thread-1", worktreePath: "/worktrees/thread-1" };
    expect(await owner.call("m5", start("k2", "dispatch_repair", extra))).toMatchObject(kept);
    expect(await owner.call("m5", { operation: "settle", dispatchKey: "k2" })).toMatchObject(kept);
    expect(await owner.call("m2", start("k3", "dispatch_review", extra))).toMatchObject(kept);
  });

  it("answers a question asked during a start without letting the work run unseen", async () => {
    await fc.assert(fc.asyncProperty(fc.nat({ max: 12 }), async (delay) => {
      const owner = makeOwner();
      const started = owner.call("m4", start("k1"));
      for (let turn = 0; turn < delay; turn += 1) await Promise.resolve();
      const asked = await owner.call("m4", { operation: "settle", dispatchKey: "k1" });
      const answer = await started;
      if (asked?.status === "not_started") expect(owner.threads.size).toBe(0);
      else expect(answer).toMatchObject({ status: "started" });
      expect(owner.turns).toHaveLength(owner.threads.size);
    }), { numRuns: PROP_RUNS });
  });

  it("refuses a late start whose key was already given up", async () => {
    const owner = makeOwner();
    expect(await owner.call("m4", { operation: "settle", dispatchKey: "k1" })).toEqual({ status: "not_started" });
    expect(await owner.call("m4", start("k1"))).toMatchObject({ status: "refused", reason: "key_retired" });
    expect(owner.threads.size).toBe(0);
  });

  it("never replaces an adopted thread that is gone", async () => {
    const owner = makeOwner();
    expect(await owner.call("m4", start("k1", "dispatch_builder", {
      existingThread: { backend: "codex", threadId: "gone" }, requireExistingThread: true,
    }))).toMatchObject({ status: "refused", reason: "start_failed" });
    expect(owner.threads.size).toBe(0);
  });
});
