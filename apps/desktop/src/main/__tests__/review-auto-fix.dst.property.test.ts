import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  ReviewAutoFixRun,
  ThreadReview,
} from "@pwragent/shared/contracts/thread-reviews";
import {
  nextReviewAutoFixRun,
  ReviewAutoFixArming,
  ReviewAutoFixDispatcher,
  ReviewAutoFixRuns,
  type ReviewAutoFixRunEvent,
  type ReviewAutoFixThread,
} from "../thread-reviews/review-auto-fix";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function createVirtualClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  return {
    now: (): number => currentMs,
    advance(deltaMs: number): number {
      currentMs += deltaMs;
      return currentMs;
    },
  };
}

class VirtualRetryDriver {
  readonly active = new Set<() => void>();

  readonly schedule = (retry: () => void): (() => void) => {
    const wrapped = () => {
      if (!this.active.delete(wrapped)) return;
      retry();
    };
    this.active.add(wrapped);
    return () => {
      this.active.delete(wrapped);
    };
  };

  fireAll(): void {
    for (const callback of [...this.active]) {
      callback();
    }
  }
}

function makeReview(
  id: string,
  threadId = "t1",
  overrides: Partial<ThreadReview> = {},
): ThreadReview {
  return {
    id,
    backend: "codex",
    threadId,
    origin: "automatic",
    sourceKey: `managed-review:${id}`,
    status: "open",
    title: `Review ${id}`,
    summary: "Findings summary",
    context: {
      workspacePath: "/repo",
      pullRequest: {
        provider: "github",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 42,
        url: "https://github.com/pwrdrvr/PwrAgent/pull/42",
      },
    },
    items: [
      {
        id: `${id}-item-1`,
        title: "Fix race condition",
        body: "Details",
        priority: 2,
        category: "correctness",
        status: "open",
        createdAt: 1_000,
        updatedAt: 1_000,
      },
    ],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

type DstOp =
  | { kind: "land"; reviewId: "r1" | "r2"; reviewTurnId: "rt1" | "rt2" }
  | { kind: "turnEnded"; turnId: "rt1" | "rt2" | "other" }
  | { kind: "threadAvailable"; target: "t1" | "repair-1" }
  | { kind: "setStackHold"; mode: "clear" | "held" | "repair" | "unavailable" }
  | { kind: "setThreadBusy"; busy: boolean }
  | { kind: "wakePr" }
  | { kind: "wakeStackOp" }
  | { kind: "fireRetries" }
  | { kind: "archive" }
  | { kind: "dispose" };

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("land" as const),
    reviewId: fc.constantFrom("r1" as const, "r2" as const),
    reviewTurnId: fc.constantFrom("rt1" as const, "rt2" as const),
  }),
  fc.record({
    kind: fc.constant("turnEnded" as const),
    turnId: fc.constantFrom("rt1" as const, "rt2" as const, "other" as const),
  }),
  fc.record({
    kind: fc.constant("threadAvailable" as const),
    target: fc.constantFrom("t1" as const, "repair-1" as const),
  }),
  fc.record({
    kind: fc.constant("setStackHold" as const),
    mode: fc.constantFrom("clear" as const, "held" as const, "repair" as const, "unavailable" as const),
  }),
  fc.record({
    kind: fc.constant("setThreadBusy" as const),
    busy: fc.boolean(),
  }),
  fc.constant({ kind: "wakePr" as const }),
  fc.constant({ kind: "wakeStackOp" as const }),
  fc.constant({ kind: "fireRetries" as const }),
  fc.constant({ kind: "archive" as const }),
  fc.constant({ kind: "dispose" as const }),
);

describe("ReviewAutoFix DST", () => {
  it("preserves at-most-once dispatch, handoff release, post-dispose fencing, and no-lost-wakeup under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 4, maxLength: 16 }),
        async (scheduler, ops) => {
          const clock = createVirtualClock();
          const retries = new VirtualRetryDriver();
          const thread: ReviewAutoFixThread = { backend: "codex", threadId: "t1" };
          const repairThread: ReviewAutoFixThread = { backend: "codex", threadId: "repair-1" };
          const reviews = new Map<string, ThreadReview>([
            ["r1", makeReview("r1", "t1")],
            ["r2", makeReview("r2", "t1")],
          ]);
          const runs = new ReviewAutoFixRuns();
          let stackMode: "clear" | "held" | "repair" | "unavailable" = "clear";
          let threadBusy = false;
          let archived = false;
          let disposed = false;
          let activeSuspensions = 0;
          const submittedCounts = new Map<string, number>();
          const landedIds = new Set<string>();
          const postDisposeViolations: string[] = [];

          const dispatcher = new ReviewAutoFixDispatcher({
            getReview: (id) => reviews.get(id),
            isThreadArchived: () => archived,
            scheduleStackRetry: retries.schedule,
            threadHasActiveTurn: () => threadBusy,
            suspendDispatch: () => {
              if (disposed) postDisposeViolations.push("suspendDispatch after dispose");
              activeSuspensions += 1;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                activeSuspensions -= 1;
              };
            },
            readStackHold: async (_review, observation) => {
              if (stackMode === "repair") observation.readActivity("codex:repair-1");
              await scheduler.schedule(Promise.resolve(), `readStackHold:${stackMode}`);
              if (stackMode === "held") return "Waiting on lower PR";
              if (stackMode === "repair") {
                observation.heldBy("codex:repair-1");
                return "Waiting on repair thread";
              }
              if (stackMode === "unavailable") {
                observation.unavailable?.();
                return "Stack status unavailable";
              }
              return undefined;
            },
            submitTurn: async () => {
              throw new Error("readStackHold is configured");
            },
            submitTurnIfIdle: async (request) => {
              if (disposed) postDisposeViolations.push("submitTurnIfIdle after dispose");
              const admitted = await request.canAdmit();
              await scheduler.schedule(Promise.resolve(), "submitTurnIfIdle:admit");
              if (!admitted || threadBusy) return { status: "busy" };
              const reviewId = request.messageOrigin.reviewAutoFix?.reviewId ?? "unknown";
              submittedCounts.set(reviewId, (submittedCounts.get(reviewId) ?? 0) + 1);
              runs.record(thread, reviewId, { kind: "queue", status: "started", at: clock.advance(10) });
              return { status: "started" };
            },
            recordRun: (target, reviewId, event) => {
              if (disposed) postDisposeViolations.push(`recordRun(${event.kind}) after dispose`);
              runs.record(target, reviewId, event);
            },
            now: clock.now,
          });

          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];
          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i]!;
            pendingOps += 1;
            const task = scheduler
              .schedule(Promise.resolve(), `op:${i}:${op.kind}`)
              .then(() => {
                clock.advance(5);
                switch (op.kind) {
                  case "land":
                    if (!disposed) landedIds.add(op.reviewId);
                    dispatcher.onReviewLanded(op.reviewId, thread, op.reviewTurnId);
                    break;
                  case "turnEnded":
                    dispatcher.onTurnEnded(thread, new Set([op.turnId]));
                    break;
                  case "threadAvailable":
                    dispatcher.onThreadAvailable(op.target === "t1" ? thread : repairThread);
                    break;
                  case "setStackHold":
                    stackMode = op.mode;
                    break;
                  case "setThreadBusy":
                    threadBusy = op.busy;
                    break;
                  case "wakePr":
                    dispatcher.wakeForPullRequest("github.com/pwrdrvr/PwrAgent#42");
                    break;
                  case "wakeStackOp":
                    dispatcher.wakeForStackOperation(thread);
                    break;
                  case "fireRetries":
                    retries.fireAll();
                    break;
                  case "archive":
                    archived = true;
                    dispatcher.onThreadArchived(thread);
                    break;
                  case "dispose":
                    disposed = true;
                    dispatcher.dispose();
                    break;
                }
              })
              .finally(() => {
                pendingOps -= 1;
              });
            opPromises.push(task);
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 500);
          await Promise.allSettled(opPromises);

          // Invariant 1: Every review dispatches at most once.
          for (const count of submittedCounts.values()) {
            expect(count).toBeLessThanOrEqual(1);
          }
          expect(postDisposeViolations).toEqual([]);

          // Invariant 2: If still alive and unarchived, clearing all holds/busy + waking must
          // deliver every landed review (no lost wakeups!) and release all handoff locks.
          if (!disposed && !archived) {
            stackMode = "clear";
            threadBusy = false;
            dispatcher.wakeForPullRequest("github.com/pwrdrvr/PwrAgent#42");
            dispatcher.onThreadAvailable(repairThread);
            dispatcher.onThreadAvailable(thread);
            retries.fireAll();
            await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 500);
            for (const reviewId of landedIds) {
              expect(submittedCounts.get(reviewId)).toBe(1);
            }
            expect(activeSuspensions).toBe(0);
          }

          // Invariant 3: After dispose(), zero active suspensions and zero retry timers remain.
          disposed = true;
          dispatcher.dispose();
          await drainSchedulerUntil(scheduler, () => scheduler.count() === 0, 200);
          expect(activeSuspensions).toBe(0);
          expect(retries.active.size).toBe(0);
          expect(postDisposeViolations).toEqual([]);
        },
      ),
      { numRuns: dstRunCount(35) },
    );
  });

  it("ignores accepted() after refused() and prevents duplicate early takeOnCompletion() from stealing a second pending start", () => {
    const thread: ReviewAutoFixThread = { backend: "codex", threadId: "t1" };
    const arming = new ReviewAutoFixArming();

    // 1. accepted() after refused() must NOT resurrect the refused start.
    const start1 = arming.starting(thread, "auto-fix");
    start1.refused();
    start1.accepted("turn-dead");
    expect(arming.armedTurnIds(thread)).toEqual([]);
    expect(arming.takeOnCompletion(thread, "turn-dead")).toBe(false);

    // 2. Duplicate early takeOnCompletion() before accepted() must NOT steal a second pending start.
    const early1 = arming.starting(thread, "auto-fix");
    const early2 = arming.starting(thread, "auto-fix");
    expect(arming.takeOnCompletion(thread, "turn-1")).toBe(true);
    // Duplicate completion event for the same turn-1 before early1.accepted("turn-1")!
    expect(arming.takeOnCompletion(thread, "turn-1")).toBe(false);
    // early2 must STILL be intact and fire once when turn-2 lands.
    early1.accepted("turn-1");
    early2.accepted("turn-2");
    expect(arming.takeOnCompletion(thread, "turn-2")).toBe(true);
  });

  it("prevents stale stackHold, queued, sendFailed, or started events from regressing running or finished runs", () => {
    const running: ReviewAutoFixRun = { phase: "running", at: 100 };
    const finished: ReviewAutoFixRun = { phase: "finished", at: 200 };

    const staleEvents: ReviewAutoFixRunEvent[] = [
      { kind: "stackHold", reason: "Late hold", at: 300 },
      { kind: "queue", status: "queued", at: 300 },
      { kind: "queue", status: "held", at: 300 },
      { kind: "sendFailed", reason: "Late error", at: 300 },
    ];

    for (const event of staleEvents) {
      expect(nextReviewAutoFixRun(running, event)).toEqual(running);
      expect(nextReviewAutoFixRun(finished, event)).toEqual(finished);
    }
    // Once finished, late queue events (including started/failed/blocked/cancelled) must leave it finished.
    expect(nextReviewAutoFixRun(finished, { kind: "queue", status: "started", at: 300 })).toEqual(finished);
    expect(nextReviewAutoFixRun(finished, { kind: "queue", status: "failed", errorMessage: "Late", at: 300 })).toEqual(finished);
    expect(nextReviewAutoFixRun(finished, { kind: "queue", status: "blocked", errorMessage: "Late", at: 300 })).toEqual(finished);
    expect(nextReviewAutoFixRun(finished, { kind: "queue", status: "cancelled", at: 300 })).toEqual(finished);
  });

  it("releases suspendDispatch handoff when onTurnEnded(reviewTurnId) raced ahead of onReviewLanded() and another turn is busy", async () => {
    const clock = createVirtualClock();
    const thread: ReviewAutoFixThread = { backend: "codex", threadId: "t1" };
    const review = makeReview("r1", "t1");
    let activeSuspensions = 0;

    const dispatcher = new ReviewAutoFixDispatcher({
      getReview: (id) => (id === "r1" ? review : undefined),
      isThreadArchived: () => false,
      threadHasActiveTurn: () => true, // Another turn (t-other) is running!
      suspendDispatch: () => {
        activeSuspensions += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeSuspensions -= 1;
        };
      },
      readStackHold: async () => undefined,
      submitTurn: async () => undefined,
      submitTurnIfIdle: async () => ({ status: "busy" }),
      recordRun: () => {},
      now: clock.now,
    });

    // Review turn rt-1 ends BEFORE onReviewLanded arrives.
    dispatcher.onTurnEnded(thread, new Set(["rt-1"]));
    await dispatcher.dispatch("r1", { thread, reviewTurnId: "rt-1" });

    // Because rt-1 already ended, recordBusy() must release the handoff lock instead of
    // keeping queued user messages frozen while unrelated turn t-other runs.
    expect(activeSuspensions).toBe(0);
    dispatcher.dispose();
  });

  it("fences post-dispose callbacks, re-entrant archive during handoff release, and retry timers after dispose()", async () => {
    const clock = createVirtualClock();
    const retries = new VirtualRetryDriver();
    const thread: ReviewAutoFixThread = { backend: "codex", threadId: "t1" };
    const review = makeReview("r1", "t1");
    const review2 = makeReview("r2", "t1");
    let resolveHold!: (value: string | undefined) => void;
    const holdPromise = new Promise<string | undefined>((resolve) => {
      resolveHold = resolve;
    });
    let activeSuspensions = 0;
    let submitCalls = 0;
    const postDisposeEvents: string[] = [];
    let disposed = false;

    const dispatcher = new ReviewAutoFixDispatcher({
      getReview: (id) => (id === "r1" ? review : id === "r2" ? review2 : undefined),
      isThreadArchived: () => false,
      scheduleStackRetry: retries.schedule,
      suspendDispatch: () => {
        activeSuspensions += 1;
        return () => {
          activeSuspensions -= 1;
          // Re-entrant onThreadArchived() while dispose() is tearing down r1 must NOT
          // emit a post-dispose cancelled run for sibling pending review r2!
          if (disposed) dispatcher.onThreadArchived(thread);
        };
      },
      readStackHold: async (_rev, observation) => {
        observation.unavailable?.();
        return await holdPromise;
      },
      submitTurn: async () => undefined,
      submitTurnIfIdle: async () => {
        submitCalls += 1;
        return { status: "started" };
      },
      recordRun: (_t, _id, event) => {
        if (disposed) postDisposeEvents.push(event.kind);
      },
      now: clock.now,
    });

    const inflight1 = dispatcher.dispatch("r1", { thread, reviewTurnId: "rt-1" });
    const inflight2 = dispatcher.dispatch("r2");
    await new Promise<void>((r) => setImmediate(r));
    expect(activeSuspensions).toBe(1);

    disposed = true;
    dispatcher.dispose();
    expect(activeSuspensions).toBe(0);

    resolveHold("Stack unavailable");
    await Promise.all([inflight1, inflight2]);

    // Post-dispose wake/archive/land calls must all be no-ops.
    dispatcher.onReviewLanded("r1", thread, "rt-1");
    dispatcher.onTurnEnded(thread, new Set(["rt-1"]));
    dispatcher.onThreadAvailable(thread);
    dispatcher.wake(thread);
    dispatcher.wakeForPullRequest("github.com/pwrdrvr/PwrAgent#42");
    dispatcher.wakeForStackOperation(thread);
    dispatcher.onThreadArchived(thread);
    await new Promise<void>((r) => setImmediate(r));

    expect(submitCalls).toBe(0);
    expect(postDisposeEvents).toEqual([]);
    expect(retries.active.size).toBe(0);
    expect(activeSuspensions).toBe(0);
  });

  it("enforces at-most-once dispatch when a duplicate onReviewLanded() arrives after the first Auto-fix turn already submitted", async () => {
    const clock = createVirtualClock();
    const thread: ReviewAutoFixThread = { backend: "codex", threadId: "t1" };
    const review = makeReview("r1", "t1");
    let submitCount = 0;

    const dispatcher = new ReviewAutoFixDispatcher({
      getReview: (id) => (id === "r1" ? review : undefined),
      isThreadArchived: () => false,
      readStackHold: async () => undefined,
      submitTurn: async () => undefined,
      submitTurnIfIdle: async (request) => {
        const ok = await request.canAdmit();
        if (!ok) return { status: "busy" };
        submitCount += 1;
        return { status: "started" };
      },
      recordRun: () => {},
      now: clock.now,
    });

    await dispatcher.dispatch("r1", { thread, reviewTurnId: "rt-1" });
    // Duplicate landing/replay for the already-submitted review id must NOT submit a second turn.
    await dispatcher.dispatch("r1", { thread, reviewTurnId: "rt-1" });
    expect(submitCount).toBe(1);
    dispatcher.dispose();
  });
});
