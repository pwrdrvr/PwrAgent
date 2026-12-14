import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { mergeCausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import {
  extractDeliveryDependencyIds,
} from "../app-server/thread-dependency-coalescing";
import {
  ThreadDependencyCoordinator,
} from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

const PARENT = { backend: "acp:antigravity" as const, threadId: "mbt-coord" };
const WORKERS = ["w1", "w2", "w3", "w4"] as const;
const PR_URL = "https://github.com/pwrdrvr/PwrAgent/pull/501";

type WorkerId = (typeof WORKERS)[number];

type Command =
  | { kind: "create-worker"; worker: WorkerId; coalesceWindowMs?: number }
  | { kind: "create-ci"; coalesceWindowMs?: number }
  | { kind: "complete-worker"; worker: WorkerId; outcome: "completed" | "failed" }
  | { kind: "set-ci"; passing: boolean; stackHold: boolean }
  | { kind: "cancel-random"; index: number }
  | { kind: "set-submit-mode"; mode: "started" | "queued" | "busy" }
  | { kind: "advance-clock"; ms: number }
  | { kind: "drain-queue"; combineAll: boolean }
  | { kind: "consumer-idle" }
  | { kind: "reconcile" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("create-worker" as const),
    worker: fc.constantFrom(...WORKERS),
    coalesceWindowMs: fc.option(fc.constantFrom(0, 5_000, 15_000), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("create-ci" as const),
    coalesceWindowMs: fc.option(fc.constantFrom(0, 5_000, 15_000), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("complete-worker" as const),
    worker: fc.constantFrom(...WORKERS),
    outcome: fc.constantFrom<"completed" | "failed">("completed", "failed"),
  }),
  fc.record({
    kind: fc.constant("set-ci" as const),
    passing: fc.boolean(),
    stackHold: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("cancel-random" as const),
    index: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant("set-submit-mode" as const),
    mode: fc.constantFrom<"started" | "queued" | "busy">("started", "queued", "busy"),
  }),
  fc.record({
    kind: fc.constant("advance-clock" as const),
    ms: fc.constantFrom(1_000, 5_000, 15_000, 20_000),
  }),
  fc.record({
    kind: fc.constant("drain-queue" as const),
    combineAll: fc.boolean(),
  }),
  fc.constant({ kind: "consumer-idle" as const }),
  fc.constant({ kind: "reconcile" as const }),
);

type Scenario = {
  defaultWindowMs: number;
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  defaultWindowMs: fc.constantFrom(0, 10_000, 15_000),
  commands: fc.array(commandArb, { minLength: 2, maxLength: 22, size: "max" }),
});

/** Models ThreadTurnQueue.combinedOrigin wrapping multiple queued entries (each possibly coalesced). */
function simulateQueueCombinedOrigin(origins: readonly AppServerThreadMessageOrigin[]): AppServerThreadMessageOrigin {
  if (origins.length === 1) return origins[0]!;
  return {
    kind: "pwragent",
    ...mergeCausalMessagingContext([...origins]),
    deliveredMessages: origins.map((origin, idx) => ({
      origin: structuredClone(origin),
      receivedAt: 1_000 + idx,
      inputItemCount: 1,
    })),
  };
}

async function replayCoalescingScenario(scenario: Scenario): Promise<void> {
  let now = 10_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; callback: () => void }>();
  const workerState: Record<WorkerId, { turnId: string; status: "in_progress" | "completed" | "failed" }> = {
    w1: { turnId: "t-w1-1", status: "in_progress" },
    w2: { turnId: "t-w2-1", status: "in_progress" },
    w3: { turnId: "t-w3-1", status: "in_progress" },
    w4: { turnId: "t-w4-1", status: "in_progress" },
  };
  let prPassing = false;
  let prFetchedAt = now;
  let stackHoldActive = false;
  let submitMode: "started" | "queued" | "busy" = "started";
  let turnSeq = 0;

  type QueuedEntry = {
    origin: AppServerThreadMessageOrigin;
    stillCurrent?: () => boolean;
  };
  const queuedEntries: QueuedEntry[] = [];
  const deliveredCounts = new Map<string, number>();

  const store = new MemoryThreadDependencyStore();
  const coordinator = new ThreadDependencyCoordinator({
    store,
    coalesceDeliveries: true,
    coalesceWindowMs: scenario.defaultWindowMs,
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: now + ms, callback });
      return id;
    },
    clearTimer: (timer) => {
      timers.delete(timer as number);
    },
    stackHold: async () => (stackHoldActive ? "Waiting on stacked base PR." : undefined),
    readThread: async ({ threadId }) => {
      if (threadId === "worker-pr") {
        return {
          turns: [],
          prs: [{
            pr: {
              provider: "github.com",
              org: "pwrdrvr",
              repo: "PwrAgent",
              number: 501,
              url: PR_URL,
              lifecycleState: "open",
              state: prPassing ? "passing" : "pending",
              checkState: prPassing ? "passing" : "pending",
              headSha: "c".repeat(40),
            },
            fetchedAt: prFetchedAt,
          }],
        };
      }
      const w = workerState[threadId as WorkerId];
      if (!w) return { turns: [], prs: [] };
      return {
        activeTurnId: w.status === "in_progress" ? w.turnId : undefined,
        turns: [{ id: w.turnId, status: w.status }],
        prs: [],
      };
    },
    submit: async (request) => {
      if (request.canAdmit) {
        const ok = await request.canAdmit();
        if (!ok) return { status: "busy" };
      }
      if (submitMode === "busy") return { status: "busy" };
      if (submitMode === "queued") {
        queuedEntries.push({
          origin: request.messageOrigin,
          stillCurrent: request.stillCurrent,
        });
        return { status: "queued" };
      }
      const turnId = `wake-${++turnSeq}`;
      for (const id of extractDeliveryDependencyIds(request.messageOrigin)) {
        deliveredCounts.set(id, (deliveredCounts.get(id) ?? 0) + 1);
      }
      return { status: "started", turnId };
    },
    confirmConsumerIdle: async () => submitMode !== "busy" && queuedEntries.length === 0,
    changed: async () => undefined,
  });

  async function fireDueTimers(): Promise<void> {
    for (let guard = 0; guard < 32; guard += 1) {
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.fireAt <= now)
        .sort((a, b) => a[1].fireAt - b[1].fireAt);
      if (!due.length) break;
      const [id, entry] = due[0]!;
      timers.delete(id);
      entry.callback();
      await coordinator["work"];
    }
  }

  async function drainQueue(combineAll: boolean): Promise<void> {
    if (!queuedEntries.length) return;
    const batches: QueuedEntry[][] = combineAll ? [queuedEntries.splice(0)] : queuedEntries.splice(0).map((e) => [e]);
    for (const batch of batches) {
      const kept: QueuedEntry[] = [];
      for (const entry of batch) {
        if (entry.stillCurrent && !entry.stillCurrent()) {
          for (const depId of extractDeliveryDependencyIds(entry.origin)) {
            await coordinator.handleDeliveryProgress({
              backend: PARENT.backend,
              threadId: PARENT.threadId,
              dependencyId: depId,
              status: "recheck",
            });
          }
        } else {
          kept.push(entry);
        }
      }
      if (!kept.length) continue;
      const combined = simulateQueueCombinedOrigin(kept.map((entry) => entry.origin));
      const turnId = `queued-wake-${++turnSeq}`;
      const depIds = extractDeliveryDependencyIds(combined);
      for (const depId of depIds) {
        deliveredCounts.set(depId, (deliveredCounts.get(depId) ?? 0) + 1);
        await coordinator.handleDeliveryProgress({
          backend: PARENT.backend,
          threadId: PARENT.threadId,
          dependencyId: depId,
          status: "started",
          turnId,
        });
      }
    }
  }

  let createSeq = 0;
  try {
    for (const cmd of scenario.commands) {
      switch (cmd.kind) {
        case "create-worker": {
          createSeq += 1;
          await coordinator.manage({
            action: "create",
            ...PARENT,
            continuation: `Work ${cmd.worker} #${createSeq}`,
            ...(cmd.coalesceWindowMs !== undefined ? { coalesceWindowMs: cmd.coalesceWindowMs } : {}),
            conditions: [{
              backend: PARENT.backend,
              threadId: cmd.worker,
              when: "turn_completed",
              turnId: workerState[cmd.worker].turnId,
              title: cmd.worker,
            }],
          });
          break;
        }
        case "create-ci": {
          createSeq += 1;
          await coordinator.manage({
            action: "create",
            ...PARENT,
            continuation: `CI #${createSeq}`,
            ...(cmd.coalesceWindowMs !== undefined ? { coalesceWindowMs: cmd.coalesceWindowMs } : {}),
            conditions: [{
              backend: PARENT.backend,
              threadId: "worker-pr",
              when: "ci_passed",
              prUrl: PR_URL,
              title: "PR 501",
            }],
          });
          break;
        }
        case "complete-worker": {
          workerState[cmd.worker].status = cmd.outcome;
          await coordinator.handleThreadEvent(
            { backend: PARENT.backend, threadId: cmd.worker },
            { id: workerState[cmd.worker].turnId, status: cmd.outcome },
          );
          break;
        }
        case "set-ci": {
          now += 100;
          prPassing = cmd.passing;
          prFetchedAt = now;
          stackHoldActive = cmd.stackHold;
          await coordinator.handlePrEvent(PR_URL);
          break;
        }
        case "cancel-random": {
          const active = [...store.rows.values()].filter((row) => row.status === "waiting" || row.status === "ready");
          if (active.length) {
            const pick = active[cmd.index % active.length]!;
            await coordinator.manage({ action: "cancel", ...PARENT, dependencyId: pick.id });
          }
          break;
        }
        case "set-submit-mode":
          submitMode = cmd.mode;
          break;
        case "advance-clock":
          now += cmd.ms;
          await fireDueTimers();
          break;
        case "drain-queue":
          await drainQueue(cmd.combineAll);
          break;
        case "consumer-idle":
          await coordinator.handleThreadEvent(PARENT, undefined, true);
          break;
        case "reconcile":
          await coordinator.reconcile();
          break;
      }

      // Invariant: no dependency is ever delivered more than once.
      for (const [depId, count] of deliveredCounts.entries()) {
        expect(count, `double delivery of ${depId}`).toBeLessThanOrEqual(1);
      }

      // Invariant: if stackHold is active, submitMode === "started", and no waiting siblings remain,
      // a newly completed non-CI worker wait must not be stranded behind a held CI wait in the same batch.
      if (
        cmd.kind === "complete-worker"
        && submitMode === "started"
        && stackHoldActive
        && queuedEntries.length === 0
      ) {
        const waitingSiblings = [...store.rows.values()].filter((row) => row.status === "waiting").length;
        if (waitingSiblings === 0 && timers.size === 0) {
          const strandedWorkers = [...store.rows.values()].filter((row) =>
            row.status === "ready"
            && row.conditions.every((c) => c.when === "turn_completed"));
          expect(strandedWorkers, "non-CI worker wait stranded behind held CI wait").toHaveLength(0);
        }
      }
    }

    // Settle phase: satisfy all prerequisites, clear stack hold & busy mode, drain timers & queue.
    submitMode = "started";
    stackHoldActive = false;
    now += 30_000;
    prPassing = true;
    prFetchedAt = now;
    for (const worker of WORKERS) {
      if (workerState[worker].status === "in_progress") {
        workerState[worker].status = "completed";
        await coordinator.handleThreadEvent(
          { backend: PARENT.backend, threadId: worker },
          { id: workerState[worker].turnId, status: "completed" },
        );
      }
    }
    await coordinator.handlePrEvent(PR_URL);
    await drainQueue(true);
    now += 30_000;
    await fireDueTimers();
    await coordinator.handleThreadEvent(PARENT, undefined, true);
    await coordinator.reconcile();
    now += 30_000;
    await fireDueTimers();
    await drainQueue(true);

    // Final Oracle assertions:
    // 1. Every non-cancelled dependency reached "delivered" (none stuck in waiting/ready/dispatching).
    for (const row of store.rows.values()) {
      if (row.status === "cancelled") continue;
      expect(row.status, `stuck dependency ${row.id} (${row.continuation})`).toBe("delivered");
      expect(deliveredCounts.get(row.id) ?? 0, `delivery count for ${row.id}`).toBe(1);
    }
    // 2. Zero timers remain armed after settling.
    expect(timers.size).toBe(0);
  } finally {
    coordinator.dispose();
  }
}

describe("ThreadDependencyCoordinator coalescing model (MBT)", () => {
  // Pinned counterexample (seed 1224403597): a coalesced batch queued ahead of another
  // queued wait gets nested inside ThreadTurnQueue's deliveredMessages; recursive
  // extractDeliveryDependencyIds must settle every member instead of stranding one in dispatching.
  it("settles every member when ThreadTurnQueue combines a queued coalesced batch with another wait", () =>
    replayCoalescingScenario({
      defaultWindowMs: 0,
      commands: [
        { kind: "set-submit-mode", mode: "queued" },
        { kind: "create-worker", worker: "w1" },
        { kind: "create-worker", worker: "w1" },
        { kind: "complete-worker", worker: "w1", outcome: "completed" },
        { kind: "advance-clock", ms: 1_000 },
        { kind: "create-worker", worker: "w1" },
      ],
    }));

  // Pinned regression: a stackHold on one CI wait inside a coalesced batch must not
  // strand an unrelated ready worker wait on the same consumer thread.
  it("dispatches unheld worker waits immediately when a co-batched CI wait hits stackHold", () =>
    replayCoalescingScenario({
      defaultWindowMs: 15_000,
      commands: [
        { kind: "set-ci", passing: false, stackHold: true },
        { kind: "create-ci" },
        { kind: "create-worker", worker: "w1" },
        { kind: "set-ci", passing: true, stackHold: true },
        { kind: "complete-worker", worker: "w1", outcome: "completed" },
      ],
    }));

  it("never drops, double-delivers, or strands coalesced waits across arbitrary interleavings", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replayCoalescingScenario), {
      numRuns: Number(process.env.MBT_RUNS ?? 20),
    });
  });
});
