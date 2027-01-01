import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, ReleaseQueuedTurnResponse } from "@pwragent/shared/contracts/agent";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  readSchedulerOwnerLiveness,
  ScheduledThreadActionService,
  schedulerOwnerId,
} from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { StateDb } from "../state/state-db";
import { openInMemoryStateDb } from "./sqlite-test-utils";

let stateDb: StateDb;
let store: ScheduledThreadActionStore;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new ScheduledThreadActionStore(stateDb);
});

afterEach(() => {
  stateDb.close();
});

function createHarness(now = 1_000) {
  const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
  const submitTurn = vi.fn(async () => ({
    status: "queued" as const,
    entry: {
      id: "scheduled-turn:scheduled-1",
      backend: "codex" as const,
      threadId: "thread-1",
      origin: "scheduled" as const,
      input: [{ type: "text" as const, text: "Follow up" }],
      createdAt: now,
    },
    position: 1,
  }));
  const submitReview = vi.fn(async () => ({
    status: "scheduled" as const,
    pendingReviewId: "review-1",
    invokingTurnId: "turn-active",
  }));
  const cancelQueuedTurn = vi.fn(() => true);
  const cancelPendingReview = vi.fn(() => true);
  const submitHeldTurn = vi.fn(async (input: { queueEntryId?: string }) => ({
    status: "held" as const,
    entry: {
      id: input.queueEntryId ?? "scheduled-turn:scheduled-1",
      backend: "codex" as const,
      threadId: "thread-1",
      origin: "scheduled" as const,
      input: [{ type: "text" as const, text: "Follow up" }],
      createdAt: now,
      manualReleaseRequired: true,
      holdReason:
        "This steering message was held after its target turn ended. Retry it when the provider is ready.",
    },
    position: 1,
  }));
  const releaseQueuedTurnWithDisposition = vi.fn(
    async (): Promise<ReleaseQueuedTurnResponse> => ({
      disposition: "started" as const,
      queueEntryId: "scheduled-turn:scheduled-1",
      turnId: "turn-retried",
    }),
  );
  const publishLocalEvent = vi.fn(async () => undefined);
  const markScheduledThreadBorn = vi.fn(async () => undefined);
  const markScheduledThreadStartTerminal = vi.fn(async () => undefined);
  const registry = {
    cancelPendingReview,
    cancelQueuedTurn,
    onEvent: (listener: (event: AgentEvent) => void | Promise<void>) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    markScheduledThreadBorn,
    markScheduledThreadStartTerminal,
    publishLocalEvent,
    releaseQueuedTurnWithDisposition,
    submitReview,
    submitHeldTurn,
    submitTurn,
  } as unknown as DesktopBackendRegistry;
  const service = new ScheduledThreadActionService({
    registry,
    store,
    now: () => now,
    setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
    clearTimer: vi.fn(),
  });
  return {
    cancelPendingReview,
    cancelQueuedTurn,
    listeners,
    markScheduledThreadBorn,
    markScheduledThreadStartTerminal,
    publishLocalEvent,
    registry,
    releaseQueuedTurnWithDisposition,
    service,
    submitReview,
    submitHeldTurn,
    submitTurn,
  };
}

describe("ScheduledThreadActionService", () => {
  it("captures PR commits before persistence and reuses them after metadata changes", async () => {
    const harness = createHarness();
    const url = "https://github.com/fixture/project/pull/1";
    const target = {
      type: "pullRequest" as const, url,
      snapshot: {
        pullRequest: { provider: "github.com", org: "fixture", repo: "project", number: 1, url },
        baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), capturedAt: 1,
      },
    };
    const prepare = vi.fn(async (request) => ({ ...request, cwd: "/fixture", target }));
    harness.registry.prepareReviewRequest = prepare;
    const request = {
      backend: "codex" as const, threadId: "thread-1", kind: "review" as const,
      scheduledFor: 20_000, displayText: `Review ${url}`,
      review: { target: { type: "pullRequest" as const, url }, runMode: "codex-sub-agent" as const },
    };
    const result = await harness.service.create(request, { id: "pr-queue" });
    expect(store.get(result.action.id)?.review?.target).toEqual(target);
    expect(result.action.displayText).toContain("bbbbbbbbbb");
    expect(prepare).toHaveBeenCalledOnce();
    expect((await harness.service.create(request, { id: "pr-queue" })).action).toEqual(result.action);
    expect(prepare).toHaveBeenCalledOnce();
    await harness.service.update({
      id: result.action.id, scheduledFor: 30_000,
      review: { target: { ...target, snapshot: { ...target.snapshot, headCommit: "forged" } } },
    });
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ target }), true);
    expect(store.get(result.action.id)?.review?.target).toEqual(target);
    prepare.mockImplementation(async () => { throw new Error("provider has changed"); });
    // A fresh scheduler instance must read the persisted capture, not resolve
    // the branch again after restart or a push.
    const restarted = createHarness();
    await restarted.service.sendNow({ id: result.action.id });
    expect(restarted.submitReview).toHaveBeenCalledWith(expect.objectContaining({ target, runMode: "codex-sub-agent" }), true);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("preserves the first cancellation's recovery intent (hidden %s)", async hidden => {
    const { service } = createHarness();
    const { action } = await service.create({
      backend: "codex", threadId: "thread-1", kind: "review", scheduledFor: 20_000, displayText: "Review",
      review: { target: { type: "uncommittedChanges" }, continuation: "Make a PR" },
    });
    await service.cancel({ id: action.id, ...(hidden && { recoverReviewStep: true }) });
    const again = await service.cancel({ id: action.id, recoverReviewStep: true });
    expect(again.action.review?.recoverOnCancel).toBe(hidden ? true : undefined);
  });

  it("bounds new review steps in UTF-8 bytes without truncation", async () => {
    const { service } = createHarness();
    const target = { type: "uncommittedChanges" } as const;
    const continuation = "😀".repeat(8192);
    const request = {
      backend: "codex", threadId: "thread-1", kind: "review", scheduledFor: 20_000, displayText: "Review",
    } as const;
    await expect(service.create({ ...request, review: { target, continuation: continuation + "a" } }))
      .rejects.toThrow("32,768");
    const { action } = await service.create({ ...request, review: { target, continuation } });
    expect(action.review?.continuation).toBe(continuation);
    await expect(service.update({ id: action.id, review: { target, continuation: continuation + "a" } }))
      .rejects.toThrow("32,768");
  });

  // A viewer on another machine never sees a review's Cyber access, so its edits omit it.
  it.each([
    ["keeps", "an edit that names none", { model: "blue" }, "daybreakBlue"],
    ["replaces", "an edit that names one", { model: "blue", cyberAccessProgram: "standard" }, "standard"],
    ["drops", "another model", { model: "plain" }, undefined],
    ["drops", "another provider", { reviewBackend: "claude", model: "blue" }, undefined],
  ] as const)("%s a scheduled review's Cyber access on %s", async (_verb, _edit, change, expected) => {
    const harness = createHarness();
    const target = { type: "uncommittedChanges" as const };
    const { action } = await harness.service.create({
      backend: "codex", threadId: "thread-1", kind: "review", scheduledFor: 20_000, displayText: "Review",
      review: { target, reviewBackend: "codex", model: "blue", cyberAccessProgram: "daybreakBlue" },
    });
    await harness.service.update({ id: action.id, review: { target, reviewBackend: "codex", ...change } });
    expect(store.get(action.id)?.review?.cyberAccessProgram).toBe(expected);
  });

  // The next step belongs to the thread, so it outlives a change of reviewer
  // by a machine that cannot see it.
  it.each([
    ["the same reviewer", { model: "blue" }, "Make a PR"],
    ["another reviewer", { reviewBackend: "claude", model: "opus" }, "Make a PR"],
    ["a new next step", { model: "blue", continuation: "Push" }, "Push"],
  ] as const)("dispatches a scheduled review with its next step after an edit to %s", async (_edit, change, expected) => {
    const harness = createHarness();
    const target = { type: "uncommittedChanges" as const };
    const { action } = await harness.service.create({
      backend: "codex", threadId: "thread-1", kind: "review", scheduledFor: 20_000, displayText: "Review",
      review: { target, reviewBackend: "codex", model: "blue", continuation: "Make a PR" },
    });
    await harness.service.update({ id: action.id, review: { target, reviewBackend: "codex", ...change } });
    await harness.service.sendNow({ id: action.id });
    expect(harness.submitReview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ continuation: expected }), true);
  });

  // Standard matters as much as Daybreak: without it the review inherits the thread's Daybreak.
  it.each(["standard", "daybreakBlue", undefined] as const)("dispatches a scheduled review with its Cyber access %s", async (program) => {
    const harness = createHarness();
    const { action } = await harness.service.create({
      backend: "codex", threadId: "thread-1", kind: "review", scheduledFor: 20_000, displayText: "Review",
      review: { target: { type: "uncommittedChanges" }, reviewBackend: "codex", model: "blue", ...(program ? { cyberAccessProgram: program } : {}) },
    });
    await harness.service.sendNow({ id: action.id });
    expect(harness.submitReview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cyberAccessProgram: program }), true);
  });

  it("persists future turns without dispatching them", async () => {
    const harness = createHarness();
    const response = await harness.service.create({
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      scheduledFor: 20_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
    });

    expect(response.action).toMatchObject({
      status: "scheduled",
      scheduledFor: 20_000,
    });
    expect(harness.submitTurn).not.toHaveBeenCalled();
    expect(store.get(response.action.id)).toMatchObject({ status: "scheduled" });
  });

  it("returns the same durable action for an idempotent admission retry", async () => {
    const harness = createHarness();
    const request = {
      backend: "codex" as const,
      threadId: "thread-1",
      kind: "turn" as const,
      scheduledFor: 20_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text" as const, text: "Follow up" }] },
    };

    const first = await harness.service.create(request, { id: "stable-action" });
    const second = await harness.service.create(
      { ...request, scheduledFor: 20_001 },
      { id: "stable-action" },
    );

    expect(second.action).toEqual(first.action);
    expect(store.list()).toHaveLength(1);
  });

  it("accepts attachment-only scheduled turns", async () => {
    const harness = createHarness();
    const response = await harness.service.create({
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      scheduledFor: 20_000,
      displayText: "",
      turn: {
        input: [{
          type: "image",
          name: "diagram.png",
          url: "data:image/png;base64,aW1hZ2U=",
        }],
      },
    });

    expect(response.action).toMatchObject({
      displayText: "",
      status: "scheduled",
    });
  });

  it("dispatches from its main-process timer without any renderer activity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const harness = createHarness();
    const service = new ScheduledThreadActionService({
      registry: harness.registry,
      store,
    });
    service.start();
    await service.create({
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      scheduledFor: 2_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
    });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
    expect(store.list()).toEqual([
      expect.objectContaining({ status: "queued" }),
    ]);
    service.dispose();
    vi.useRealTimers();
  });

  it("claims due turns and hands them to the registry FIFO once", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });

    await harness.service.evaluateDueActions();
    await harness.service.evaluateDueActions();

    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
    expect(harness.submitTurn).toHaveBeenCalledWith(expect.objectContaining({
      queueEntryId: "scheduled-turn:scheduled-1",
      origin: "scheduled",
    }));
    expect(store.get("scheduled-1")).toMatchObject({
      status: "queued",
      queueEntryId: "scheduled-turn:scheduled-1",
    });
  });

  it("holds a due turn on a locked thread instead of failing it", async () => {
    const harness = createHarness(20_000);
    const refusal = "This thread is locked: Parked. Unlock it before starting a turn.";
    harness.submitTurn.mockRejectedValueOnce(new Error(refusal));
    harness.submitHeldTurn.mockImplementationOnce(async (input: { queueEntryId?: string }) => ({
      status: "queued" as const,
      entry: {
        id: input.queueEntryId ?? "scheduled-turn:scheduled-1",
        backend: "codex" as const,
        threadId: "thread-1",
        origin: "scheduled" as const,
        input: [{ type: "text" as const, text: "Follow up" }],
        createdAt: 20_000,
        manualReleaseRequired: true,
        holdReason: refusal,
      },
      position: 1,
    }) as never);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });

    await harness.service.evaluateDueActions();

    expect(harness.submitHeldTurn).toHaveBeenCalledWith(expect.objectContaining({
      queueEntryId: "scheduled-turn:scheduled-1",
      origin: "scheduled",
      holdReason: refusal,
    }));
    expect(store.get("scheduled-1")).toMatchObject({
      status: "held",
      queueEntryId: "scheduled-turn:scheduled-1",
      errorMessage: refusal,
    });

    harness.service.start();
    const queueEvent = async (manualReleaseRequired: boolean): Promise<void> => {
      for (const listener of harness.listeners) {
        await listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: "scheduled-turn:scheduled-1",
              origin: "scheduled",
              status: "queued",
              manualReleaseRequired,
              ...(manualReleaseRequired ? { errorMessage: refusal } : {}),
            },
          },
        } as never);
      }
    };
    // Republished while the lock still holds it: nothing was released.
    await queueEvent(true);
    expect(store.get("scheduled-1")).toMatchObject({ status: "held" });
    // The unlock's release takes a lease before the queue starts it.
    await queueEvent(false);
    expect(store.get("scheduled-1")).toMatchObject({ status: "queued", errorMessage: undefined });
    harness.service.dispose();
  });

  it("persists a registry hold and retries its existing queue entry", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    await harness.service.evaluateDueActions();
    harness.service.start();

    for (const listener of harness.listeners) {
      await listener({
        backend: "codex",
        notification: {
          method: "thread/turnQueue/updated",
          params: {
            threadId: "thread-1",
            queueEntryId: "scheduled-turn:scheduled-1",
            origin: "scheduled",
            status: "held",
            errorMessage: "Provider unavailable",
          },
        },
      });
    }

    expect(store.get("scheduled-1")).toMatchObject({
      status: "held",
      queueEntryId: "scheduled-turn:scheduled-1",
      errorMessage: "Provider unavailable",
      manualReleaseRequired: true,
    });
    const retried = await harness.service.sendNow({ id: "scheduled-1" });
    expect(retried.action).toMatchObject({
      status: "started",
      turnId: "turn-retried",
    });
    expect(harness.submitHeldTurn).not.toHaveBeenCalled();
    expect(harness.releaseQueuedTurnWithDisposition)
      .toHaveBeenCalledWith("scheduled-turn:scheduled-1", expect.objectContaining({
        backend: "codex", threadId: "thread-1", origin: "scheduled",
        input: [{ type: "text", text: "Follow up" }],
      }));
    harness.service.dispose();
  });

  // Its source says whose input it is, and decides the rules for tools.
  it.each([true, false])("keeps the operator as the source of a message only while the text is the operator's (contact %s)", async (contact) => {
    const harness = createHarness(5_000);
    store.create({
      id: "scheduled-1", backend: "codex", threadId: "thread-1", kind: "turn", origin: "desktop", scheduledFor: 10_000,
      displayText: "Follow up", now: 1_000,
      turn: { input: [{ type: "text", text: "Follow up" }], steerFallbackInputSource: "desktop", reviewFix: true },
    });
    const input = [{ type: "text" as const, text: "Edited" }];
    const messageOrigin = contact ? { kind: "messaging" as const } : undefined;
    const { action } = await harness.service.update({ id: "scheduled-1", turn: { input, ...(messageOrigin && { messageOrigin }) } });
    expect(action.turn).toEqual({ input, reviewFix: true, ...(contact ? { messageOrigin } : { steerFallbackInputSource: "desktop" }) });
    harness.service.dispose();
  });

  // The owner's queue refuses a contact when the thread has Full Access by then.
  it.each([
    [undefined, { status: "cancelled" }],
    ["This contact is not allowed", { status: "failed", errorMessage: "This contact is not allowed" }],
  ])("tells a refused queue entry from a cancelled one (%s)", async (errorMessage, expected) => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1", backend: "codex", threadId: "thread-1", kind: "turn", origin: "messaging", scheduledFor: 10_000,
      displayText: "Follow up", turn: { input: [{ type: "text", text: "Follow up" }] }, now: 1_000,
    });
    harness.submitTurn.mockResolvedValueOnce({ status: "queued", entry: {
      id: "scheduled-turn:scheduled-1", backend: "codex", threadId: "thread-1", origin: "scheduled", createdAt: 1,
      input: [{ type: "text", text: "Follow up" }],
    } } as never);
    await harness.service.evaluateDueActions();
    harness.service.start();
    for (const listener of harness.listeners) {
      await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: "thread-1", queueEntryId: "scheduled-turn:scheduled-1", origin: "scheduled", status: "cancelled",
        ...(errorMessage && { errorMessage }),
      } } });
    }
    expect(store.get("scheduled-1")).toMatchObject(expected);
    harness.service.dispose();
  });

  it("does not claim a later action until the current admission settles", async () => {
    const harness = createHarness(20_000);
    let releaseFirst!: () => void;
    harness.submitTurn.mockImplementationOnce(() => new Promise((resolve) => {
      releaseFirst = () => resolve({
        status: "queued" as const,
        entry: {
          id: "scheduled-turn:scheduled-1",
          backend: "codex" as const,
          threadId: "thread-1",
          origin: "scheduled" as const,
          input: [{ type: "text" as const, text: "First" }],
          createdAt: 20_000,
        },
        position: 1,
      });
    }));
    for (const [id, text, createdAt] of [
      ["scheduled-1", "First", 1_000],
      ["scheduled-2", "Second", 2_000],
    ] as const) {
      store.create({
        id,
        backend: "codex",
        threadId: "thread-1",
        kind: "turn",
        origin: "desktop",
        scheduledFor: 10_000,
        displayText: text,
        turn: { input: [{ type: "text", text }] },
        now: createdAt,
      });
    }

    const evaluating = harness.service.evaluateDueActions();
    await vi.waitFor(() => expect(harness.submitTurn).toHaveBeenCalledTimes(1));

    expect(store.get("scheduled-1")?.status).toBe("dispatching");
    expect(store.get("scheduled-2")?.status).toBe("scheduled");

    releaseFirst();
    await evaluating;
    expect(harness.submitTurn).toHaveBeenCalledTimes(2);
  });

  it("does not recover an expired claim while its scheduler process is alive", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    const first = new ScheduledThreadActionService({
      registry: harness.registry,
      store,
      now: () => 20_000,
      ownerId: "instance-1",
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn(() => ({}) as ReturnType<typeof setInterval>),
      clearLeaseTimer: vi.fn(),
    });
    first.start();
    await vi.waitFor(() => expect(harness.submitTurn).toHaveBeenCalledTimes(1));
    let ownerAlive = true;
    let secondHeartbeat: (() => void) | undefined;
    const second = new ScheduledThreadActionService({
      registry: harness.registry,
      store,
      now: () => 100_000,
      ownerId: "instance-2",
      isOwnerAlive: (ownerId) => ownerId === "instance-1" && ownerAlive,
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn((callback) => {
        secondHeartbeat = callback;
        return {} as ReturnType<typeof setInterval>;
      }),
      clearLeaseTimer: vi.fn(),
    });

    second.start();
    await Promise.resolve();

    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
    expect(store.get("scheduled-1")?.status).toBe("queued");

    ownerAlive = false;
    secondHeartbeat?.();
    await vi.waitFor(() => expect(harness.submitTurn).toHaveBeenCalledTimes(2));
    expect(store.get("scheduled-1")?.status).toBe("queued");
    second.dispose();
    first.dispose();
  });

  it("keeps queued claims leased when the scheduler stops before the registry", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    const first = new ScheduledThreadActionService({
      registry: harness.registry,
      store,
      now: () => 20_000,
      ownerId: "instance-1",
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn(() => ({}) as ReturnType<typeof setInterval>),
      clearLeaseTimer: vi.fn(),
    });
    first.start();
    await vi.waitFor(() => expect(harness.submitTurn).toHaveBeenCalledTimes(1));

    first.dispose();
    const second = new ScheduledThreadActionService({
      registry: harness.registry,
      store,
      now: () => 20_001,
      ownerId: "instance-2",
      setTimer: vi.fn(() => ({}) as ReturnType<typeof setTimeout>),
      clearTimer: vi.fn(),
      setLeaseTimer: vi.fn(() => ({}) as ReturnType<typeof setInterval>),
      clearLeaseTimer: vi.fn(),
    });
    second.start();
    await Promise.resolve();

    expect(store.get("scheduled-1")?.status).toBe("queued");
    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
    second.dispose();
  });

  it("sends a future action now through the same atomic claim", async () => {
    const harness = createHarness(5_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 50_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });

    const first = await harness.service.sendNow({ id: "scheduled-1" });
    await expect(harness.service.sendNow({ id: "scheduled-1" }))
      .rejects.toThrow("no longer scheduled");

    expect(first.action.status).toBe("queued");
    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
  });

  it("keeps a stale steer held until send-now explicitly releases it", async () => {
    const harness = createHarness(5_000);
    const created = await harness.service.create(
      {
        backend: "codex",
        threadId: "thread-1",
        kind: "turn",
        origin: "desktop",
        scheduledFor: 5_000,
        manualReleaseRequired: true,
        displayText: "Follow up",
        turn: { input: [{ type: "text", text: "Follow up" }], steerFallbackInputSource: "desktop" },
      },
      { id: "stale-steer-1", steerFallbackInputSource: "federation" },
    );

    expect(created.action).toMatchObject({
      status: "held",
      manualReleaseRequired: true,
      turn: { steerFallbackInputSource: "federation" },
    });
    expect(harness.submitTurn).not.toHaveBeenCalled();
    expect(harness.submitHeldTurn).not.toHaveBeenCalled();

    const retried = await harness.service.sendNow({ id: created.action.id });

    expect(retried.action).toMatchObject({
      status: "started",
      turnId: "turn-retried",
    });
    expect(harness.submitHeldTurn).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      threadId: "thread-1",
      queueEntryId: `scheduled-turn:${created.action.id}`,
    }), "federation");
    expect(harness.releaseQueuedTurnWithDisposition)
      .toHaveBeenCalledWith(`scheduled-turn:${created.action.id}`, expect.objectContaining({
        backend: "codex", threadId: "thread-1", origin: "scheduled",
        turnInputSource: "federation",
        input: [{ type: "text", text: "Follow up" }],
      }));
  });

  it("keeps a stale steer retryable when provider admission is still blocked", async () => {
    const harness = createHarness(5_000);
    harness.releaseQueuedTurnWithDisposition
      .mockResolvedValueOnce({
        disposition: "blocked",
        queueEntryId: "scheduled-turn:scheduled-1",
        errorMessage: "provider still offline",
      })
      .mockResolvedValueOnce({
        disposition: "started",
        queueEntryId: "scheduled-turn:scheduled-1",
        turnId: "turn-retried",
      });
    const created = await harness.service.create(
      {
        backend: "codex",
        threadId: "thread-1",
        kind: "turn",
        origin: "desktop",
        scheduledFor: 5_000,
        manualReleaseRequired: true,
        displayText: "Follow up",
        turn: { input: [{ type: "text", text: "Follow up" }] },
      },
      { id: "stale-steer-1" },
    );

    const blocked = await harness.service.sendNow({ id: created.action.id });
    expect(blocked.action).toMatchObject({
      status: "held",
      errorMessage: "provider still offline",
      manualReleaseRequired: true,
    });

    const retried = await harness.service.sendNow({ id: created.action.id });
    expect(retried.action).toMatchObject({
      status: "started",
      turnId: "turn-retried",
    });
    expect(harness.releaseQueuedTurnWithDisposition).toHaveBeenCalledTimes(2);
  });

  it("does not reconstruct an existing acceptance that is no longer waiting", async () => {
    const harness = createHarness(5_000);
    harness.releaseQueuedTurnWithDisposition
      .mockResolvedValueOnce({ disposition: "blocked", queueEntryId: "scheduled-turn:missing", errorMessage: "Offline" })
      .mockResolvedValueOnce({ disposition: "not_found", queueEntryId: "scheduled-turn:missing" });
    await harness.service.create({ backend: "codex", threadId: "thread-1", kind: "turn", scheduledFor: 5_000,
      manualReleaseRequired: true, displayText: "Retry", turn: { input: [{ type: "text", text: "Retry" }] } }, { id: "missing" });
    await harness.service.sendNow({ id: "missing" });
    expect(harness.submitHeldTurn).toHaveBeenCalledOnce();
    expect((await harness.service.sendNow({ id: "missing" })).action.status).toBe("held");
    expect(harness.submitHeldTurn).toHaveBeenCalledOnce();
    expect(harness.submitTurn).not.toHaveBeenCalled();
  });

  it("rejects send-now when backend admission fails without losing the error", async () => {
    const harness = createHarness(5_000);
    harness.submitTurn.mockRejectedValueOnce(new Error("backend offline"));
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 50_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });

    await expect(harness.service.sendNow({ id: "scheduled-1" }))
      .rejects.toThrow("backend offline");

    expect(store.get("scheduled-1")).toMatchObject({
      status: "failed",
      errorMessage: "backend offline",
    });
  });

  it("rejects an immediately due create when backend admission fails", async () => {
    const harness = createHarness(5_000);
    harness.submitTurn.mockRejectedValueOnce(new Error("backend unavailable"));

    await expect(harness.service.create({
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      scheduledFor: 5_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
    })).rejects.toThrow("backend unavailable");

    expect(store.list({ includeTerminal: true })).toEqual([
      expect.objectContaining({
        status: "failed",
        errorMessage: "backend unavailable",
      }),
    ]);
  });

  it("dismisses a failed action so a fresh projection no longer reads it", async () => {
    const harness = createHarness(5_000);
    harness.submitTurn.mockRejectedValueOnce(
      new Error("Thread already has an active turn in progress"),
    );
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 50_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    await expect(harness.service.sendNow({ id: "scheduled-1" })).rejects.toThrow();
    // What a projection reads on its first refresh.
    expect(store.list({ includeFailed: true }).map((action) => action.id))
      .toEqual(["scheduled-1"]);
    harness.markScheduledThreadStartTerminal.mockClear();
    harness.publishLocalEvent.mockClear();

    const response = await harness.service.cancel({ id: "scheduled-1" });

    expect(response.action).toMatchObject({ id: "scheduled-1", status: "cancelled" });
    expect(store.list({ includeFailed: true })).toEqual([]);
    // Open windows drop the row from the published update.
    expect(harness.publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/scheduledAction/updated",
        params: { action: expect.objectContaining({ status: "cancelled" }) },
      },
    });
    // A second window deleting the same row changes nothing, and a thread
    // born from the action keeps its failed scheduled start.
    await expect(harness.service.cancel({ id: "scheduled-1" }))
      .resolves.toMatchObject({ action: { status: "cancelled" } });
    expect(harness.markScheduledThreadStartTerminal).not.toHaveBeenCalled();
    expect(harness.publishLocalEvent).toHaveBeenCalledTimes(1);
  });

  it("cancels an action already waiting in the registry", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    await harness.service.evaluateDueActions();

    const response = await harness.service.cancel({ id: "scheduled-1" });

    expect(harness.cancelQueuedTurn).toHaveBeenCalledWith(
      "scheduled-turn:scheduled-1",
      "Scheduled action cancelled.",
    );
    expect(response.action.status).toBe("cancelled");
    expect(harness.markScheduledThreadStartTerminal).toHaveBeenCalledWith({
      actionId: "scheduled-1",
      backend: "codex",
      state: "cancelled",
      threadId: "thread-1",
    });
  });

  it("accepts cancellation when the registry event wins the store race", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    await harness.service.evaluateDueActions();
    harness.cancelQueuedTurn.mockImplementation(() => {
      store.markCancelled("scheduled-1", 20_000);
      return true;
    });

    await expect(harness.service.cancel({ id: "scheduled-1" }))
      .resolves.toMatchObject({
        action: { status: "cancelled" },
      });
  });

  it("cancels a held action whose process-local queue entry was lost", async () => {
    const harness = createHarness(20_000);
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      manualReleaseRequired: true,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    store.claim("scheduled-1", {
      now: 2_000,
      ownerId: "scheduler-1",
      leaseExpiresAt: 32_000,
    });
    store.markQueued(
      "scheduled-1",
      "scheduled-turn:scheduled-1",
      2_001,
      "scheduler-1",
    );
    store.markHeld(
      "scheduled-1",
      "scheduled-turn:scheduled-1",
      "Provider unavailable",
      2_002,
      "scheduler-1",
    );
    harness.cancelQueuedTurn.mockReturnValueOnce(false);

    await expect(harness.service.cancel({ id: "scheduled-1" }))
      .resolves.toMatchObject({
        action: { status: "cancelled" },
      });
    expect(harness.cancelQueuedTurn).toHaveBeenCalledWith(
      "scheduled-turn:scheduled-1",
      "Scheduled action cancelled.",
    );
  });

  it("tracks a scheduled review until the registry actually starts it", async () => {
    const harness = createHarness(20_000);
    harness.service.start();
    const response = await harness.service.create({
      backend: "codex",
      threadId: "thread-1",
      kind: "review",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "/review",
      review: { target: { type: "uncommittedChanges" }, runMode: "pwragent-sub-agent" },
    });

    expect(harness.submitReview).toHaveBeenCalledWith(expect.objectContaining({ runMode: "pwragent-sub-agent" }), true);

    expect(store.get(response.action.id)).toMatchObject({
      status: "queued",
      queueEntryId: "review-1",
    });
    expect(harness.submitReview).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: response.action.id,
      }),
      true,
    );
    await Promise.all([...harness.listeners].map((listener) => listener({
      backend: "codex",
      notification: {
        method: "thread/reviewStart/updated",
        params: {
          threadId: "thread-1",
          pendingReviewId: "review-1",
          status: "started",
          reviewTurnId: "review-turn-1",
        },
      },
    })));
    expect(store.get(response.action.id)).toMatchObject({
      status: "started",
      turnId: "review-turn-1",
    });
    expect(harness.markScheduledThreadBorn).toHaveBeenCalledWith({
      actionId: response.action.id,
      backend: "codex",
      threadId: "thread-1",
    });
    harness.service.dispose();
  });
});

describe("readSchedulerOwnerLiveness", () => {
  const identity = { processId: 9_100_001, instanceId: "runtime-v2-owner", startedAt: 1_700_000_000_000 };
  const probes = (processAlive: boolean, markerLive: boolean) => ({
    isProcessAlive: (processId: number) => processAlive && processId === identity.processId,
    isRuntimeIdentityLive: (candidate: typeof identity) => markerLive
      && candidate.instanceId === identity.instanceId
      && candidate.processId === identity.processId
      && candidate.startedAt === identity.startedAt,
  });

  it("matches the runtime identity, so a reused process ID is not the owner", () => {
    const ownerId = schedulerOwnerId(identity);
    expect(readSchedulerOwnerLiveness(ownerId, probes(true, true))).toBe("alive");
    expect(readSchedulerOwnerLiveness(ownerId, probes(true, false))).toBe("unconfirmed");
    expect(readSchedulerOwnerLiveness(ownerId, probes(false, false))).toBe("dead");
  });

  it("decides an older build's owner ID by its process ID, and a malformed one as dead", () => {
    expect(readSchedulerOwnerLiveness(`scheduler:${identity.processId}:token`, probes(true, false))).toBe("alive");
    expect(readSchedulerOwnerLiveness(`scheduler:${identity.processId}:token`, probes(false, false))).toBe("dead");
    expect(readSchedulerOwnerLiveness("instance-1", probes(true, true))).toBe("dead");
    expect(readSchedulerOwnerLiveness("scheduler:0:token", probes(true, true))).toBe("dead");
  });
});
