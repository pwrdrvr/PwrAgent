import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { StateDb } from "../state/state-db";
import { resetReviewAutoFixArmingForTests } from "../thread-reviews/review-auto-fix";
import { installThreadTodoRuntime, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { createDeferred, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

let db: StateDb;
let tempStateDbDir: string | undefined;
let runSequence = 0;
vi.mock("../state/app-state", async (importOriginal) => ({
  ...await importOriginal<typeof import("../state/app-state")>(),
  getAppStateDb: () => db,
}));

function nextThread() {
  return { backend: "codex" as const, threadId: `queued-review-owner-${++runSequence}` };
}

type ReviewSpec = {
  autoFix: boolean;
  hasFindings: boolean;
  stackHeld: boolean;
};

type QueuedReviewScenario = {
  reviews: readonly ReviewSpec[];
  useReadStackHold: boolean;
  emitIdleDuringPrepare: boolean;
  slowStackHold: boolean;
  queuedUserMessage: boolean;
  concurrentSubmit?: boolean;
  failFirstAutoFix?: boolean;
};

function reviewTarget(index: number) {
  return {
    type: "commit" as const,
    sha: (index + 1).toString(16).padStart(40, "0"),
    title: `PR #${185 + index}`,
  };
}

function findingsNotification(threadId: string, index: number, turnId: string, hasFindings: boolean) {
  return {
    method: "item/completed" as const,
    params: {
      threadId,
      turnId,
      item: {
        id: `review-result-${index}`,
        type: "exitedReviewMode",
        review: "",
        reviewOutput: {
          overall_correctness: hasFindings ? "patch is incorrect" : "patch is correct",
          overall_explanation: hasFindings ? `Finding for review ${index}` : `Clean review ${index}`,
          findings: hasFindings
            ? [{
                title: `Fix finding ${index}`,
                body: `Finding body for review ${index}.`,
                code_location: { absolute_file_path: `/repo/file-${index}.ts`, line_range: { start: 1, end: 1 } },
                priority: 2,
              }]
            : [],
        },
      },
    },
  };
}

function completedNotification(threadId: string, turnId: string) {
  return {
    method: "turn/completed" as const,
    params: {
      threadId,
      turnId,
      turn: { id: turnId, status: "completed" as const, output: [] },
    },
  };
}

async function waitUntil(predicate: () => boolean, label: string, maxTicks = 200): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/**
 * Model: queueing N reviews (with optional Auto-fix) in a row on one thread
 * runs each review in FIFO order, runs each eligible unheld Auto-fix
 * immediately after its review and before the next queued review, never fails a
 * queued review with "active turn in progress", never strands a review behind a
 * stack-held Auto-fix, and never leaks turn-queue dispatch suspensions.
 */
async function replayQueuedReviews(scenario: QueuedReviewScenario): Promise<void> {
  const thread = nextThread();

  let nextTurnNumber = 0;
  let activeProviderTurn: string | undefined;
  const overlappingStarts: string[] = [];
  const startedSequence: string[] = [];
  const failedScheduledReviews: Array<{ pendingReviewId: string; error: string }> = [];
  const reviewTurnByIndex = new Map<number, string>();
  const reviewIndexByTurn = new Map<string, number>();

  const client = new MockBackendClient({
    initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
  });

  vi.spyOn(client, "startReview").mockImplementation(async (params) => {
    if (activeProviderTurn !== undefined) {
      overlappingStarts.push(`review while ${activeProviderTurn} active`);
    }
    const targetSha = params.target.type === "commit" ? params.target.sha : "";
    const index = Number.parseInt(targetSha, 16) - 1;
    const turnId = `review-turn-${index}`;
    activeProviderTurn = turnId;
    reviewTurnByIndex.set(index, turnId);
    reviewIndexByTurn.set(turnId, index);
    startedSequence.push(`review:${index}`);
    return { threadId: params.threadId, reviewThreadId: params.threadId, turnId };
  });

  vi.spyOn(client, "startTurn").mockImplementation(async (params) => {
    if (activeProviderTurn !== undefined) {
      overlappingStarts.push(`turn while ${activeProviderTurn} active`);
    }
    const text = params.input[0]?.type === "text" ? params.input[0].text : "";
    const fixMatch = /Fix finding (\d+)/.exec(text);
    const turnId = `turn-${++nextTurnNumber}`;
    activeProviderTurn = turnId;
    if (fixMatch) {
      startedSequence.push(`autofix:${fixMatch[1]}`);
    } else if (text.includes("could not start the review")) {
      startedSequence.push("failure-notice");
    } else {
      startedSequence.push(`user:${text}`);
    }
    return { threadId: params.threadId, turnId };
  });

  const overlayStore = createOverlayStoreMock();
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    overlayStore,
    threadTitleGenerationService: null,
  });

  let idleRaces: Array<Promise<void>> = [];
  if (scenario.emitIdleDuringPrepare) {
    // Simulate async PR/target preparation inside startReview (before
    // reserveStart) overlapping a concurrent thread/status/changed(idle),
    // reproducing profile-default.main.log lines 7077-7082.
    const reviewService = registryModules(registry).managedReviewService as unknown as {
      prepareReviewRequest: (params: unknown, trustedSnapshot: boolean) => Promise<unknown>;
    };
    const originalPrepare = reviewService.prepareReviewRequest.bind(reviewService);
    vi.spyOn(reviewService, "prepareReviewRequest").mockImplementation(async (params, trustedSnapshot) => {
      const prepared = await originalPrepare(params, trustedSnapshot);
      if (trustedSnapshot && startedSequence.length > 0 && activeProviderTurn === undefined) {
        idleRaces.push(client.emit({
          method: "thread/status/changed",
          params: { threadId: thread.threadId, status: { type: "idle" } },
        }));
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return prepared;
    });
  }

  if (scenario.failFirstAutoFix) {
    let failedAutoFixCount = 0;
    const assertInference = registry.assertThreadCodexInferenceAvailable.bind(registry);
    vi.spyOn(registry, "assertThreadCodexInferenceAvailable").mockImplementation(async (params) => {
      const origin = (params as { messageOrigin?: { reviewAutoFix?: unknown } }).messageOrigin;
      if (origin?.reviewAutoFix && failedAutoFixCount === 0) {
        failedAutoFixCount++;
        throw new Error("Inference unavailable for auto-fix");
      }
      await assertInference(params);
    });
  }

  let stackHoldsReleased = false;
  try {
    installThreadTodoRuntime({
      registry,
      broadcast: () => {},
      listProjects: async () => [],
      readDefaultMergeMethod: () => "squash",
      ...(scenario.useReadStackHold
        ? {
            readReviewStackHold: async (review) => {
              if (scenario.slowStackHold) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              if (stackHoldsReleased) return undefined;
              const match = /Fix finding (\d+)/.exec(review.items[0]?.title ?? "");
              const index = match ? Number(match[1]) : -1;
              return scenario.reviews[index]?.stackHeld ? `Held by lower PR for review ${index}` : undefined;
            },
          }
        : {}),
      feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
    });

    registry.onEvent(({ notification }) => {
      if (notification.method === "thread/reviewStart/updated" && notification.params.status === "failed") {
        failedScheduledReviews.push({
          pendingReviewId: typeof notification.params.pendingReviewId === "string"
            ? notification.params.pendingReviewId
            : "unknown",
          error: typeof notification.params.error === "string"
            ? notification.params.error
            : "unknown",
        });
      }
    });

    // Queue all reviews in a row via submitReview, either concurrently or sequentially.
    if (scenario.concurrentSubmit) {
      const submitted = await Promise.all(
        scenario.reviews.map((spec, index) =>
          registry.submitReview({
            ...thread,
            idempotencyKey: `action-${index}`,
            target: reviewTarget(index),
            afterReview: spec.autoFix ? "auto-fix" : "wait",
          })),
      );
      expect(submitted.filter((result) => result.status === "started")).toHaveLength(1);
      expect(submitted.filter((result) => result.status === "scheduled")).toHaveLength(scenario.reviews.length - 1);
    } else {
      const first = await registry.submitReview({
        ...thread,
        idempotencyKey: "action-0",
        target: reviewTarget(0),
        afterReview: scenario.reviews[0]!.autoFix ? "auto-fix" : "wait",
      });
      expect(first.status).toBe("started");

      for (let index = 1; index < scenario.reviews.length; index++) {
        const queued = await registry.submitReview({
          ...thread,
          idempotencyKey: `action-${index}`,
          target: reviewTarget(index),
          afterReview: scenario.reviews[index]!.autoFix ? "auto-fix" : "wait",
        });
        expect(queued.status).toBe("scheduled");
      }
    }

    if (scenario.queuedUserMessage) {
      await registry.submitTurn({
        ...thread,
        input: [{ type: "text", text: "follow-up" }],
      });
    }

    // Drive every active turn to completion until all reviews and turns settle.
    const expectedMainTurns = scenario.reviews.length
      + scenario.reviews.filter((r) => r.autoFix && r.hasFindings && (!scenario.useReadStackHold || !r.stackHeld)).length
      + (scenario.queuedUserMessage ? 1 : 0);

    for (let step = 0; step < expectedMainTurns + 2; step++) {
      if (activeProviderTurn === undefined) {
        try {
          await waitUntil(() => activeProviderTurn !== undefined || failedScheduledReviews.length > 0, `next turn #${step}`, 40);
        } catch {
          break;
        }
      }
      if (failedScheduledReviews.length > 0) break;
      const turnId = activeProviderTurn;
      if (!turnId) break;

      const reviewIndex = reviewIndexByTurn.get(turnId);
      if (reviewIndex !== undefined) {
        await client.emit(findingsNotification(thread.threadId, reviewIndex, turnId, scenario.reviews[reviewIndex]!.hasFindings));
      }

      activeProviderTurn = undefined;
      await client.emit(completedNotification(thread.threadId, turnId));
      if (idleRaces.length > 0) {
        const pending = idleRaces;
        idleRaces = [];
        await Promise.all(pending);
      }
    }

    // Release any stack-held Auto-fixes and drive them to completion too.
    const heldAutoFixes = scenario.useReadStackHold
      ? scenario.reviews.filter((r) => r.autoFix && r.hasFindings && r.stackHeld).length
      : 0;
    if (heldAutoFixes > 0 && failedScheduledReviews.length === 0) {
      stackHoldsReleased = true;
      await registry.publishLocalEvent({
        backend: thread.backend,
        notification: { method: "thread/stackHold/updated", params: { threadId: thread.threadId, opId: "op", held: false } },
      });
      for (let step = 0; step < heldAutoFixes + 2; step++) {
        if (activeProviderTurn === undefined) {
          try {
            await waitUntil(() => activeProviderTurn !== undefined, `held autofix #${step}`, 40);
          } catch {
            break;
          }
        }
        const turnId = activeProviderTurn;
        if (!turnId) break;
        activeProviderTurn = undefined;
        await client.emit(completedNotification(thread.threadId, turnId));
      }
    }

    expect(failedScheduledReviews).toEqual([]);
    await waitUntil(() => activeProviderTurn === undefined, "final idle", 20);

    const expectedBeforeStackRelease: string[] = [];
    let skippedFirstFix = false;
    for (let index = 0; index < scenario.reviews.length; index++) {
      const spec = scenario.reviews[index]!;
      expectedBeforeStackRelease.push(`review:${index}`);
      if (spec.autoFix && spec.hasFindings && (!scenario.useReadStackHold || !spec.stackHeld)) {
        if (scenario.failFirstAutoFix && !skippedFirstFix) {
          skippedFirstFix = true;
        } else {
          expectedBeforeStackRelease.push(`autofix:${index}`);
        }
      }
    }
    if (scenario.queuedUserMessage) {
      expectedBeforeStackRelease.push("user:follow-up");
    }
    const expectedHeldAutoFixes = scenario.useReadStackHold
      ? scenario.reviews.filter((r) => r.autoFix && r.hasFindings && r.stackHeld).length
        - (scenario.failFirstAutoFix && !skippedFirstFix && heldAutoFixes > 0 ? 1 : 0)
      : 0;

    expect({
      failedScheduledReviews,
      overlappingStarts,
      startedPrefix: startedSequence.slice(0, expectedBeforeStackRelease.length),
      failureNotices: startedSequence.filter((entry) => entry === "failure-notice"),
      totalStarted: startedSequence.length,
    }).toEqual({
      failedScheduledReviews: [],
      overlappingStarts: [],
      startedPrefix: expectedBeforeStackRelease,
      failureNotices: [],
      totalStarted: expectedBeforeStackRelease.length + expectedHeldAutoFixes,
    });

    // Dispatch suspensions and active-turn state must never leak.
    const probe = await registry.submitTurnIfIdle({
      ...thread,
      input: [{ type: "text", text: "idle-probe" }],
    });
    expect(probe.status).toBe("started");
    if (probe.status === "started") {
      activeProviderTurn = undefined;
      await client.emit(completedNotification(thread.threadId, probe.turnId));
    }
  } finally {
    resetThreadTodoServiceForTests();
    resetReviewAutoFixArmingForTests();
    await registry.close();
  }
}

describe("queued reviews with Auto-fix dispatch gating", () => {
  beforeAll(() => {
    const temp = createTempStateDb("pwragent-queued-reviews-");
    tempStateDbDir = temp.tempDir;
    db = StateDb.open(temp.dbPath);
  });

  afterAll(() => {
    db.close();
    if (tempStateDbDir) removeTempStateDbDir(tempStateDbDir);
  });

  afterEach(() => vi.restoreAllMocks());

  // Reported regression: 3 reviews queued in a row with Auto-fix; review 0 clean,
  // review 1 has findings, review 2 queued behind it while Codex emits idle + completed
  // and review 2 prepares asynchronously (reproducing profile-default.main.log:7077-7082).
  it("runs 3 queued reviews with Auto-fix sequentially without active-turn failure", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: false, stackHeld: false },
        { autoFix: true, hasFindings: true, stackHeld: false },
        { autoFix: true, hasFindings: true, stackHeld: false },
      ],
      useReadStackHold: true,
      emitIdleDuringPrepare: true,
      slowStackHold: false,
      queuedUserMessage: false,
    });
  });

  // Also reproduces the same active-turn failure when a queued user message
  // races a scheduled review across concurrent idle during review preparation.
  it("does not fail a scheduled review when idle races with a queued user message", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: false, hasFindings: false, stackHeld: false },
        { autoFix: false, hasFindings: false, stackHeld: false },
      ],
      useReadStackHold: true,
      emitIdleDuringPrepare: true,
      slowStackHold: false,
      queuedUserMessage: true,
    });
  });

  // Pinned case: stack-held Auto-fix releases its handoff so the next queued
  // review starts immediately without stranding; Auto-fix runs once hold clears.
  it("does not strand a queued review behind a stack-held Auto-fix", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: true, stackHeld: true },
        { autoFix: false, hasFindings: false, stackHeld: false },
      ],
      useReadStackHold: true,
      emitIdleDuringPrepare: true,
      slowStackHold: true,
      queuedUserMessage: true,
    });
  });

  // Pinned case: non-readStackHold path (submitTurn at queue index 0) still
  // gives Auto-fix precedence over a queued review.
  it("runs Auto-fix ahead of a queued review even without readStackHold", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: true, stackHeld: false },
        { autoFix: false, hasFindings: false, stackHeld: false },
      ],
      useReadStackHold: false,
      emitIdleDuringPrepare: false,
      slowStackHold: false,
      queuedUserMessage: false,
    });
  });

  // Pinned counterexample from MBT: without readStackHold, once Auto-fix 0
  // completes, review 1 must still start before a queued user follow-up rather
  // than seeing the completing Auto-fix entry as still active at stage 16.
  it("starts the next queued review before a queued user message once Auto-fix completes", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: true, stackHeld: false },
        { autoFix: false, hasFindings: false, stackHeld: false },
      ],
      useReadStackHold: false,
      emitIdleDuringPrepare: false,
      slowStackHold: false,
      queuedUserMessage: true,
    });
  });

  // Pinned case: an Auto-fix admission failure releases the boundary so the
  // next queued review still starts instead of stranding or cancelling.
  it("starts the next queued review when Auto-fix fails before starting a turn", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: true, stackHeld: false },
        { autoFix: true, hasFindings: true, stackHeld: false },
      ],
      useReadStackHold: true,
      emitIdleDuringPrepare: false,
      slowStackHold: true,
      queuedUserMessage: false,
      failFirstAutoFix: true,
    });
  });

  // Pinned case: 3 concurrent submitReview calls on an idle thread serialize
  // cleanly without any active-turn collision.
  it("queues concurrent submitReview calls cleanly without active-turn errors", async () => {
    await replayQueuedReviews({
      reviews: [
        { autoFix: true, hasFindings: true, stackHeld: false },
        { autoFix: true, hasFindings: false, stackHeld: false },
        { autoFix: true, hasFindings: true, stackHeld: false },
      ],
      useReadStackHold: true,
      emitIdleDuringPrepare: true,
      slowStackHold: false,
      queuedUserMessage: false,
      concurrentSubmit: true,
    });
  });

  // Pinned regression: a review submitted while a Codex review start holds its
  // start reservation must receive awaitingTurnBoundary, rebind to the real
  // review turn once accepted, and start after that turn completes.
  it("rebinds and drains a review scheduled during an active Codex start reservation", async () => {
    const thread = nextThread();
    const firstStartEntered = createDeferred<void>();
    const releaseFirstStart = createDeferred<void>();
    const startedReviews: string[] = [];
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
    });
    vi.spyOn(client, "startReview").mockImplementation(async (params) => {
      const sha = params.target.type === "commit" ? params.target.sha : "";
      const index = Number.parseInt(sha, 16) - 1;
      startedReviews.push(`review:${index}`);
      if (index === 0) {
        firstStartEntered.resolve();
        await releaseFirstStart.promise;
      }
      return { threadId: params.threadId, reviewThreadId: params.threadId, turnId: `review-turn-${index}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    try {
      const firstPromise = registry.submitReview({
        ...thread,
        idempotencyKey: "res-0",
        target: reviewTarget(0),
        afterReview: "wait",
      });
      await firstStartEntered.promise;
      const second = await registry.submitReview({
        ...thread,
        idempotencyKey: "res-1",
        target: reviewTarget(1),
        afterReview: "wait",
      });
      expect(second.status).toBe("scheduled");

      releaseFirstStart.resolve();
      const first = await firstPromise;
      expect(first.status).toBe("started");

      await client.emit(completedNotification(thread.threadId, "review-turn-0"));
      await waitUntil(() => startedReviews.length === 2, "second review starts after first completes", 40);
      expect(startedReviews).toEqual(["review:0", "review:1"]);
      await client.emit(completedNotification(thread.threadId, "review-turn-1"));
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  });

  // Pinned regression: a review scheduled while a non-turn Codex start
  // reservation (e.g. agent/compact) is held must drain once the reservation
  // releases without starting a turn.
  it("drains a review scheduled during a non-turn Codex start reservation when it releases", async () => {
    const thread = nextThread();
    const startedReviews: string[] = [];
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
    });
    vi.spyOn(client, "startReview").mockImplementation(async (params) => {
      startedReviews.push(params.threadId);
      return { threadId: params.threadId, reviewThreadId: params.threadId, turnId: "review-turn-0" };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    try {
      const { turnState } = registryModules(registry);
      const reservation = turnState.reserveStart(thread.threadId, "agent");
      const queued = await registry.submitReview({
        ...thread,
        idempotencyKey: "non-turn-res-0",
        target: reviewTarget(0),
        afterReview: "wait",
      });
      expect(queued.status).toBe("scheduled");
      expect(startedReviews).toEqual([]);

      turnState.releaseStart(thread.threadId, reservation);
      await waitUntil(() => startedReviews.length === 1, "review drains after reservation release", 40);
      expect(startedReviews).toEqual([thread.threadId]);
      await client.emit(completedNotification(thread.threadId, "review-turn-0"));
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  });

  // Pinned regression: if Review 2 arrives while Review 1 is draining via
  // drainDeferredReviewStarts and Review 1 fails without starting a failure-
  // notice turn, Review 2 must still drain on the idle thread instead of stranding.
  it("does not strand a newly submitted deferred review when an in-flight deferred drain fails quietly", async () => {
    const thread = nextThread();
    const firstDrainEntered = createDeferred<void>();
    const failFirstDrain = createDeferred<void>();
    const startedReviews: string[] = [];
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
    });
    vi.spyOn(client, "startReview").mockImplementation(async (params) => {
      const sha = params.target.type === "commit" ? params.target.sha : "";
      const index = Number.parseInt(sha, 16) - 1;
      if (index === 0) {
        firstDrainEntered.resolve();
        await failFirstDrain.promise;
        throw new Error("Simulated review 0 failure");
      }
      startedReviews.push(`review:${index}`);
      return { threadId: params.threadId, reviewThreadId: params.threadId, turnId: `review-turn-${index}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    try {
      const resume = registry.suspendTurnQueueDispatch(thread);
      const firstQueued = await registry.submitReview({
        ...thread,
        idempotencyKey: "quiet-fail-0",
        target: reviewTarget(0),
        afterReview: "wait",
        messagingSource: { ownerId: "msg-owner-1", requestId: "msg-req-1" },
      });
      expect(firstQueued.status).toBe("scheduled");

      // Release suspension so Review 0 enters drainDeferredReviewStarts.
      resume();
      await firstDrainEntered.promise;

      // Submit Review 1 while Review 0 is actively draining.
      const secondQueued = await registry.submitReview({
        ...thread,
        idempotencyKey: "quiet-fail-1",
        target: reviewTarget(1),
        afterReview: "wait",
      });
      expect(secondQueued.status).toBe("scheduled");

      // Fail Review 0 without a failure-notice turn (messagingSource suppresses notices).
      failFirstDrain.resolve();
      await waitUntil(() => startedReviews.length === 1, "Review 1 drains after Review 0 fails quietly", 40);
      expect(startedReviews).toEqual(["review:1"]);
      await client.emit(completedNotification(thread.threadId, "review-turn-1"));
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  });

  // Pinned regression: releasing a dispatch suspension after close or during
  // shutdown must never start deferred reviews during teardown.
  it("does not start deferred reviews when queue suspensions release during close or shutdown", async () => {
    const thread = nextThread();
    const startedReviews: string[] = [];
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
    });
    vi.spyOn(client, "startReview").mockImplementation(async (params) => {
      startedReviews.push(params.threadId);
      return { threadId: params.threadId, reviewThreadId: params.threadId, turnId: "review-turn-0" };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    const resumeForShutdown = registry.suspendTurnQueueDispatch(thread);
    const resumeForClose = registry.suspendTurnQueueDispatch(thread);
    const queued = await registry.submitReview({
      ...thread,
      idempotencyKey: "shutdown-0",
      target: reviewTarget(0),
      afterReview: "wait",
    });
    expect(queued.status).toBe("scheduled");

    await registry.stopRunningTurnsForShutdown();
    resumeForShutdown();
    await registry.close();
    resumeForClose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startedReviews).toEqual([]);
    resetThreadTodoServiceForTests();
    resetReviewAutoFixArmingForTests();
  });

  it("never fails or reorders queued reviews across Auto-fix, stack holds, and concurrent idle", async () => {
    const reviewSpec = fc.record({
      autoFix: fc.boolean(),
      hasFindings: fc.boolean(),
      stackHeld: fc.boolean(),
    });
    const scenarioArb = fc.record({
      reviews: fc.array(reviewSpec, { minLength: 2, maxLength: 3, size: "max" }),
      useReadStackHold: fc.boolean(),
      emitIdleDuringPrepare: fc.boolean(),
      slowStackHold: fc.boolean(),
      queuedUserMessage: fc.boolean(),
      concurrentSubmit: fc.boolean(),
      failFirstAutoFix: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(scenarioArb, replayQueuedReviews),
      { numRuns: 5 },
    );
  });
});
