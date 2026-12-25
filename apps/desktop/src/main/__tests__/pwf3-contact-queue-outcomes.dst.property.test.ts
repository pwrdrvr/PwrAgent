import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  transitionQueueNotice,
  type QueueNoticeEvent,
  type QueueNoticeOutcome,
  type QueueNoticeState,
} from "@pwragent/owner-core/queue-notice-lifecycle";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { CONTACT_FULL_ACCESS_REFUSAL } from "@pwragent/shared/messaging-causal-context";
import {
  createContactQueueTracker,
  type ContactQueueSubscription,
  type ContactQueueWatchClient,
} from "../federation/pwf3-contact-queue-outcomes";
import { MessagingBackendEventRouter } from "../messaging/core/messaging-backend-event-router";
import type { MessagingBackendEventHost } from "../messaging/core/messaging-backend-event-context";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  SimulatedEnvelopeQueue,
} from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

type TurnStartReceipt = Extract<Receipt, { tag: "turn.start" }>;

const PEER = "owner";
const THREAD = { backend: "codex", threadId: "t" } as const;
const RETENTION_MS = 10_000;

function makeReceipt(
  requestId: string,
  queueEntryId: string,
  acceptedAtMs: number,
  patch: Partial<TurnStartReceipt> = {},
): TurnStartReceipt {
  return {
    tag: "turn.start",
    owner: PEER,
    requestId,
    target: { backend: THREAD.backend, threadId: THREAD.threadId, refusalReason: true },
    payloadHash: new Uint8Array(32),
    state: "accepted",
    acceptedAtMs: BigInt(acceptedAtMs),
    updatedAtMs: BigInt(acceptedAtMs),
    expiresAtMs: BigInt(acceptedAtMs + RETENTION_MS),
    queueEntryId,
    snapshot: { epoch: 1n, seq: 1n },
    ...patch,
  } as TurnStartReceipt;
}

type FaultAction =
  | { kind: "ownerOutcome"; outcome: "started" | "cancelled" | "refused" | "failed" }
  | { kind: "deliver"; pick: number }
  | { kind: "duplicate"; pick: number }
  | { kind: "drop"; pick: number }
  | { kind: "abortMidResume" }
  | { kind: "disconnect"; transientError: boolean; delayFailed: boolean }
  | { kind: "reconnect" }
  | { kind: "rejectResume" }
  | { kind: "clockAdvance"; ms: number }
  | { kind: "clockJumpBackward"; ms: number }
  | { kind: "noticeAccepted" }
  | { kind: "noticeReady" };

interface SimulatedWatch {
  readonly sessionId: number;
  readonly controller: AbortController;
  readonly changed: (receipt: Receipt) => void;
  readonly failed: (error: unknown) => void;
  suspended: boolean;
  current?: { readonly state: Receipt };
  resumeMode: "normal" | "abortMidResume" | "reject";
  sub: ContactQueueSubscription;
}

async function runContactQueueDst(actions: readonly FaultAction[], scheduler: fc.Scheduler) {
  const clock = createSimulatedClock(1_700_000_000_000);
  const startNow = clock.now();
  const requestId = "req-dst-1";
  const queueEntryId = "q-dst-1";
  const remoteThreadKey = federatedThreadIdentityKey(buildFederatedThreadRef({
    backend: THREAD.backend, instanceId: PEER, threadId: THREAD.threadId,
  }));
  const noticeKey = `${remoteThreadKey}:${queueEntryId}`;

  let ownerReceipt: TurnStartReceipt = makeReceipt(requestId, queueEntryId, startNow);
  let ownerFinalOutcome: QueueNoticeOutcome | undefined;
  let elapsedMonotonic = 0;

  let sessionSeq = 1;
  let activeSession: { id: number; controller: AbortController; client: ContactQueueWatchClient } | undefined;
  const allWatches: SimulatedWatch[] = [];
  let pendingResumeMode: SimulatedWatch["resumeMode"] = "normal";
  const envelopeQueue = new SimulatedEnvelopeQueue<{ watch: SimulatedWatch; receipt: TurnStartReceipt }>();
  const delayedFailures: Array<() => void> = [];

  const states = new Map<string, QueueNoticeState<string>>();
  const retirements: Array<{ key: string; outcome: QueueNoticeOutcome }> = [];
  let noticeAccepted = false;
  let noticeReady = false;

  async function applySharedQueueNoticeEvent(key: string, event: QueueNoticeEvent<string>) {
    const transition = transitionQueueNotice(states.get(key), event);
    if (!transition.state) return;
    states.set(key, transition.state);
    if (transition.retire) {
      retirements.push({ key, outcome: transition.retire.outcome });
    }
  }

  const host = {
    applySharedQueueNoticeEvent,
    reconcileQueuedAgentMessagingOrigin: vi.fn(async () => undefined),
    bindingsForAgentTurn: vi.fn(async () => []),
    filterBindingsForChannel: () => [],
    retireAnsweredAsyncQuestionnaires: vi.fn(async () => undefined),
    rememberContextUsageSummary: vi.fn(),
    handleBackendRequestResolved: vi.fn(async () => undefined),
    deliver: vi.fn(async () => undefined),
    newIntentId: (prefix: string) => prefix,
    deliveredThreadNoticeKeys: new Set<string>(),
  } as unknown as MessagingBackendEventHost;

  const router = new MessagingBackendEventRouter({
    store: {
      findActiveBindingsForThread: async () => [],
      revokeDefaultAgentAssignmentsForTarget: async () => undefined,
    } as never,
    now: clock.now,
    logger: {},
    host: () => host,
  });

  const emittedEvents: AgentEvent[] = [];
  const pendingRouterPromises: Promise<void>[] = [];

  const tracker = createContactQueueTracker({
    client: peer => (peer === PEER ? activeSession?.client : undefined),
    nextHop: peer => (peer === PEER ? PEER : undefined),
    now: clock.now,
    emit: event => {
      emittedEvents.push(event);
      pendingRouterPromises.push(router.handleBackendEvent(event));
    },
  });

  function createSession() {
    const id = sessionSeq++;
    const controller = new AbortController();
    const client: ContactQueueWatchClient = {
      threadsVersion: 10,
      sessionSignal: controller.signal,
      subscribeCommand(_scope: Lookup, changed: (r: Receipt) => void, failed: (e: unknown) => void) {
        const mode = pendingResumeMode;
        pendingResumeMode = "normal";
        const watch: SimulatedWatch = {
          sessionId: id,
          controller,
          changed,
          failed,
          suspended: false,
          resumeMode: mode,
          sub: {
            get current() { return watch.current; },
            suspend() {
              watch.suspended = true;
            },
            resume() {
              return scheduler.schedule(Promise.resolve(), `resume:${id}:${allWatches.length}`).then(() => {
                if (watch.suspended) return;
                if (watch.resumeMode === "abortMidResume") {
                  // Mirrors NativeSubscriptionClient.open line 68: session aborts
                  // while read() is in flight and open() returns without calling failed().
                  controller.abort();
                  return;
                }
                if (watch.resumeMode === "reject") {
                  throw new Error("Transient subscribeCommand resume rejection");
                }
                if (controller.signal.aborted) return;
                watch.current = { state: structuredClone(ownerReceipt) };
              });
            },
          },
        };
        allWatches.push(watch);
        return watch.sub;
      },
    };
    activeSession = { id, controller, client };
    return activeSession;
  }

  function advanceMonotonic(ms: number) {
    clock.advance(ms);
    elapsedMonotonic += ms;
  }

  try {
    const initial = createSession();
    tracker.watch(PEER, ownerReceipt, initial.client);

    for (const action of actions) {
      switch (action.kind) {
        case "ownerOutcome": {
          if (ownerFinalOutcome) break;
          const nextSeq = ownerReceipt.snapshot.seq + 1n;
          if (action.outcome === "started") {
            ownerReceipt = makeReceipt(requestId, queueEntryId, startNow, {
              state: "dispatched",
              result: { turnId: "t-next" },
              snapshot: { epoch: 1n, seq: nextSeq },
            });
            ownerFinalOutcome = { status: "started", turnId: "t-next" };
          } else if (action.outcome === "cancelled") {
            ownerReceipt = makeReceipt(requestId, queueEntryId, startNow, {
              state: "completed",
              outcome: "cancelled",
              snapshot: { epoch: 1n, seq: nextSeq },
            });
            ownerFinalOutcome = { status: "cancelled" };
          } else if (action.outcome === "refused") {
            ownerReceipt = makeReceipt(requestId, queueEntryId, startNow, {
              state: "completed",
              outcome: "cancelled",
              result: { refusalReason: CONTACT_FULL_ACCESS_REFUSAL },
              snapshot: { epoch: 1n, seq: nextSeq },
            });
            ownerFinalOutcome = { status: "cancelled", reason: CONTACT_FULL_ACCESS_REFUSAL };
          } else {
            ownerReceipt = makeReceipt(requestId, queueEntryId, startNow, {
              state: "uncertain",
              snapshot: { epoch: 1n, seq: nextSeq },
            });
            ownerFinalOutcome = { status: "failed" };
          }
          for (const watch of allWatches) {
            if (!watch.suspended && !watch.controller.signal.aborted) {
              envelopeQueue.enqueue({ watch, receipt: structuredClone(ownerReceipt) });
            }
          }
          break;
        }
        case "deliver": {
          const item = envelopeQueue.take(action.pick);
          if (item && !item.watch.suspended && !item.watch.controller.signal.aborted) {
            item.watch.changed(item.receipt);
          }
          break;
        }
        case "duplicate": {
          const item = envelopeQueue.peek(action.pick);
          if (item && !item.watch.suspended && !item.watch.controller.signal.aborted) {
            item.watch.changed(structuredClone(item.receipt));
          }
          break;
        }
        case "drop": {
          // On a real PWF3 stream, losing a batch triggers a cursor gap / SUB_RESET
          // (or transport close) rather than silently blackholing an open TCP link.
          const dropped = envelopeQueue.drop(action.pick);
          if (dropped && !dropped.watch.suspended) {
            dropped.watch.suspended = true;
            dropped.watch.failed(E.ERR_PEER_DISCONNECTED);
          }
          break;
        }
        case "abortMidResume": {
          pendingResumeMode = "abortMidResume";
          break;
        }
        case "rejectResume": {
          pendingResumeMode = "reject";
          break;
        }
        case "disconnect": {
          if (!activeSession) break;
          const dying = activeSession;
          activeSession = undefined;
          dying.controller.abort();
          const affected = allWatches.filter(w => w.sessionId === dying.id && !w.suspended);
          const trigger = () => {
            for (const w of affected) {
              if (!w.suspended) {
                w.suspended = true;
                w.failed(action.transientError ? E.ERR_PEER_DISCONNECTED : E.ERR_PEER_OFFLINE);
              }
            }
          };
          if (action.delayFailed) {
            delayedFailures.push(trigger);
          } else {
            trigger();
          }
          break;
        }
        case "reconnect": {
          if (activeSession && !activeSession.controller.signal.aborted) break;
          createSession();
          tracker.resume(PEER);
          break;
        }
        case "clockAdvance": {
          advanceMonotonic(action.ms);
          break;
        }
        case "clockJumpBackward": {
          clock.jump(-action.ms);
          break;
        }
        case "noticeAccepted": {
          if (!noticeAccepted) {
            noticeAccepted = true;
            await applySharedQueueNoticeEvent(noticeKey, { type: "accepted", entry: queueEntryId });
          }
          break;
        }
        case "noticeReady": {
          if (noticeAccepted && !noticeReady) {
            noticeReady = true;
            await applySharedQueueNoticeEvent(noticeKey, { type: "noticeReady" });
          }
          break;
        }
      }
      if (scheduler.count() > 0) {
        await scheduler.waitOne();
      }
    }

    // Flush any delayed disconnect failures from prior sessions.
    for (const fn of delayedFailures.splice(0)) fn();

    // Ensure notice lifecycle completes so any observed outcome can retire.
    if (!noticeAccepted) {
      noticeAccepted = true;
      await applySharedQueueNoticeEvent(noticeKey, { type: "accepted", entry: queueEntryId });
    }
    if (!noticeReady) {
      noticeReady = true;
      await applySharedQueueNoticeEvent(noticeKey, { type: "noticeReady" });
    }

    // Drain any in-flight scheduled resume tasks before final recovery check.
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);

    // If the entry has not expired yet, ensure connectivity is stable and deliver
    // remaining envelopes so we verify liveness (no silent stall).
    const shouldBeAlive = elapsedMonotonic < RETENTION_MS;
    if (ownerFinalOutcome && shouldBeAlive) {
      pendingResumeMode = "normal";
      if (!activeSession || activeSession.controller.signal.aborted) {
        createSession();
      }
      tracker.resume(PEER);
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      while (envelopeQueue.size > 0) {
        const item = envelopeQueue.take(0);
        if (item && !item.watch.suspended && !item.watch.controller.signal.aborted) {
          item.watch.changed(item.receipt);
        }
      }
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
    }

    await Promise.all(pendingRouterPromises);

    // Invariant 1: Never emit or retire more than once.
    expect(emittedEvents.length).toBeLessThanOrEqual(1);
    expect(retirements.length).toBeLessThanOrEqual(1);

    // Invariant 2: When an outcome occurred before expiry and connectivity settled,
    // the notice MUST retire exactly once with the exact expected outcome.
    if (ownerFinalOutcome && shouldBeAlive) {
      expect(emittedEvents).toHaveLength(1);
      expect(retirements).toHaveLength(1);
      expect(retirements[0]!.outcome).toEqual(ownerFinalOutcome);
    }

    // Invariant 3: After an outcome is delivered, zero active watches remain.
    if (emittedEvents.length > 0) {
      expect(allWatches.filter(w => !w.suspended)).toHaveLength(0);
    }

    return { emittedEvents, retirements, allWatches, tracker, elapsedMonotonic };
  } finally {
    tracker.dispose();
    // Invariant 4: Dispose leaves zero active watches.
    expect(allWatches.filter(w => !w.suspended)).toHaveLength(0);
    clock.restore();
  }
}

it("recovers when session aborts mid-resume without invoking failed", async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), async scheduler => {
      await runContactQueueDst([
        { kind: "abortMidResume" },
        { kind: "disconnect", transientError: true, delayFailed: false },
        { kind: "reconnect" },
        { kind: "ownerOutcome", outcome: "refused" },
        { kind: "reconnect" },
      ], scheduler);
    }),
    { numRuns: 5 },
  );
});

it("switches to a replacement session even if reconnect arrives before old failed", async () => {
  const clock = createSimulatedClock(1_700_000_000_000);
  const emitted: AgentEvent[] = [];
  const session1Controller = new AbortController();
  const session2Controller = new AbortController();
  let currentSession = 1;
  const session2Watches: Array<{ changed: (r: Receipt) => void }> = [];
  const makeClient = (id: number, signal: AbortSignal): ContactQueueWatchClient => ({
    threadsVersion: 10,
    sessionSignal: signal,
    subscribeCommand(_scope, changed) {
      if (id === 2) session2Watches.push({ changed });
      return {
        current: undefined,
        suspend() {},
        resume: async () => undefined,
      };
    },
  });
  const client1 = makeClient(1, session1Controller.signal);
  const client2 = makeClient(2, session2Controller.signal);
  const tracker = createContactQueueTracker({
    client: () => (currentSession === 1 ? client1 : client2),
    nextHop: () => PEER,
    now: clock.now,
    emit: event => emitted.push(event),
  });
  try {
    const start = clock.now();
    tracker.watch(PEER, makeReceipt("req-swap", "q-swap", start), client1);
    // Session 1 aborts and Session 2 attaches BEFORE Session 1's failed() runs.
    session1Controller.abort();
    currentSession = 2;
    tracker.resume(PEER);

    expect(session2Watches).toHaveLength(1);
    session2Watches[0]!.changed(makeReceipt("req-swap", "q-swap", start, {
      state: "completed",
      outcome: "cancelled",
      result: { refusalReason: CONTACT_FULL_ACCESS_REFUSAL },
      snapshot: { epoch: 1n, seq: 2n },
    }));
    expect(emitted).toHaveLength(1);
  } finally {
    tracker.dispose();
    clock.restore();
  }
});

it("recovers when watch.resume() rejects directly without invoking failed", async () => {
  const clock = createSimulatedClock(1_700_000_000_000);
  const emitted: AgentEvent[] = [];
  const controller = new AbortController();
  let attempts = 0;
  const start = clock.now();
  const client: ContactQueueWatchClient = {
    threadsVersion: 10,
    sessionSignal: controller.signal,
    subscribeCommand() {
      attempts += 1;
      const attempt = attempts;
      let current: { readonly state: Receipt } | undefined;
      return {
        get current() { return current; },
        suspend() {},
        async resume() {
          if (attempt === 1) throw new Error("transient resume failure");
          current = {
            state: makeReceipt("req-rej", "q-rej", start, {
              state: "dispatched",
              result: { turnId: "t-after-reject" },
              snapshot: { epoch: 1n, seq: 2n },
            }),
          };
        },
      };
    },
  };
  const tracker = createContactQueueTracker({
    client: () => client,
    nextHop: () => PEER,
    now: clock.now,
    emit: event => emitted.push(event),
  });
  try {
    tracker.watch(PEER, makeReceipt("req-rej", "q-rej", start), client);
    await new Promise<void>(resolve => setImmediate(resolve));
    // Next reconnect / resume must retry because attempt 1 rejected.
    tracker.resume(PEER);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(attempts).toBe(2);
    expect(emitted).toHaveLength(1);
  } finally {
    tracker.dispose();
    clock.restore();
  }
});

it("does not stretch TTL across backward wall-clock jumps", async () => {
  const clock = createSimulatedClock(1_700_000_000_000);
  let activeWatches = 0;
  const emitted: AgentEvent[] = [];
  const controller = new AbortController();
  const client: ContactQueueWatchClient = {
    threadsVersion: 10,
    sessionSignal: controller.signal,
    subscribeCommand(_scope, _changed, _failed) {
      activeWatches += 1;
      let suspended = false;
      return {
        current: undefined,
        suspend() {
          if (!suspended) {
            suspended = true;
            activeWatches -= 1;
          }
        },
        resume: async () => undefined,
      };
    },
  };
  const tracker = createContactQueueTracker({
    client: () => client,
    nextHop: () => PEER,
    now: clock.now,
    emit: event => emitted.push(event),
  });
  try {
    tracker.watch(PEER, makeReceipt("req-clock", "q-clock", clock.now()), client);
    expect(activeWatches).toBe(1);

    // Advance 6s of a 10s TTL (observed on resume), then jump wall clock
    // backward by 60s (NTP step), then advance 5s more (11s monotonic > 10s TTL).
    clock.advance(6_000);
    tracker.resume(PEER);
    expect(activeWatches).toBe(1);
    clock.jump(-60_000);
    tracker.resume(PEER);
    expect(activeWatches).toBe(1);
    clock.advance(5_000);

    // Entry MUST expire despite the backward wall-clock jump.
    tracker.resume(PEER);
    expect(activeWatches).toBe(0);
    expect(emitted).toHaveLength(0);
  } finally {
    tracker.dispose();
    clock.restore();
  }
});

const faultActionArb: fc.Arbitrary<FaultAction> = fc.oneof(
  fc.record({
    kind: fc.constant("ownerOutcome" as const),
    outcome: fc.constantFrom("started" as const, "cancelled" as const, "refused" as const, "failed" as const),
  }),
  fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat(8) }),
  fc.record({ kind: fc.constant("duplicate" as const), pick: fc.nat(8) }),
  fc.record({ kind: fc.constant("drop" as const), pick: fc.nat(8) }),
  fc.constant({ kind: "abortMidResume" as const }),
  fc.constant({ kind: "rejectResume" as const }),
  fc.record({
    kind: fc.constant("disconnect" as const),
    transientError: fc.boolean(),
    delayFailed: fc.boolean(),
  }),
  fc.constant({ kind: "reconnect" as const }),
  fc.record({ kind: fc.constant("clockAdvance" as const), ms: fc.integer({ min: 100, max: 3_000 }) }),
  fc.record({ kind: fc.constant("clockJumpBackward" as const), ms: fc.integer({ min: 100, max: 30_000 }) }),
  fc.constant({ kind: "noticeAccepted" as const }),
  fc.constant({ kind: "noticeReady" as const }),
);

it("preserves exactly-once delivery, liveness, and watch cleanup under arbitrary faults and clock jumps", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(faultActionArb, { minLength: 1, maxLength: 18, size: "max" }),
      fc.scheduler(),
      async (actions, scheduler) => {
        await runContactQueueDst(actions, scheduler);
      },
    ),
    { numRuns: dstRunCount(25) },
  );
});

const messagingOrigin: AppServerThreadMessageOrigin = {
  kind: "messaging",
  messaging: {
    platform: "telegram",
    surface: { id: "chat", kind: "dm", title: "Release" },
    actor: { platformUserId: "42", displayName: "Alice", username: "alice" },
  },
  causalMessagingSource: {
    ownerId: "profile", requestId: "req", connectionId: "bot", surfaceSelector: "surface", instanceId: "viewer",
  },
};

function emitQueueUpdate(graph: Awaited<ReturnType<typeof network>>, threadId: string, params: Record<string, unknown>) {
  const event: AgentEvent = {
    backend: THREAD.backend,
    notification: {
      method: "thread/turnQueue/updated",
      params: { threadId, origin: "messaging", ...params },
    } as AgentEvent["notification"],
  };
  for (const listener of graph.owner.listeners) listener(event);
}

it("does not evict an active queued contact watch after 135 completed queued contact messages", async () => {
  const graph = await network(false, true);
  const received: AgentEvent[] = [];
  graph.viewer.onQueueOutcome(event => received.push(event));

  // Queue Message 0 on thread t-0 and keep it waiting while 135 other queued
  // contact messages complete and close their watches on the same session
  // (exceeding the owner's 128-entry command-watch cap).
  const first = await graph.backend.startTurn({
    backend: THREAD.backend,
    threadId: "t-0",
    input: [{ type: "text", text: "Wait on long turn" }],
    messageOrigin: messagingOrigin,
  });
  expect(first.queueStatus).toBe("queued");

  // Let Message 0's subscribeCommand finish installing its owner command feed.
  await new Promise<void>(resolve => setTimeout(resolve, 25));

  const burstTotal = 135;
  for (let start = 1; start <= burstTotal; start += 25) {
    const count = Math.min(25, burstTotal - start + 1);
    const starts = await Promise.all(
      Array.from({ length: count }, (_, offset) => {
        const i = start + offset;
        return graph.backend.startTurn({
          backend: THREAD.backend,
          threadId: `t-${i}`,
          input: [{ type: "text", text: `Burst ${i}` }],
          messageOrigin: messagingOrigin,
        }).then(queued => ({ i, queued }));
      }),
    );
    for (const { i, queued } of starts) {
      expect(queued.queueStatus).toBe("queued");
      emitQueueUpdate(graph, `t-${i}`, {
        queueEntryId: queued.queueEntryId,
        status: "started",
        turnId: `turn-${i}`,
      });
    }
    const expected = start + count - 1;
    await vi.waitFor(() => {
      expect(received).toHaveLength(expected);
    }, { timeout: 3_000 });
  }

  // Zero eviction retries: exactly 1 command.receipt lookup per queued message.
  expect(graph.methods.filter(method => method === "command.receipt")).toHaveLength(burstTotal + 1);

  // Now refuse Message 0 for Full Access. Its command feed must still be live
  // on the owner without having been evicted by the 135 completed watches.
  emitQueueUpdate(graph, "t-0", {
    queueEntryId: first.queueEntryId,
    status: "cancelled",
    errorMessage: CONTACT_FULL_ACCESS_REFUSAL,
  });

  await vi.waitFor(() => {
    expect(received).toHaveLength(burstTotal + 1);
  }, { timeout: 2_000 });
  expect(received[burstTotal]).toMatchObject({
    backend: THREAD.backend,
    federationTarget: { scope: "remote", instanceId: "owner" },
    notification: {
      method: "thread/turnQueue/updated",
      params: {
        threadId: "t-0",
        queueEntryId: first.queueEntryId,
        status: "cancelled",
        errorMessage: CONTACT_FULL_ACCESS_REFUSAL,
      },
    },
  });
}, 15_000);

it("force-restarts a relayed watch when Lane 1 directory delta beats Lane 3 SUB_RESET", () => {
  const clock = createSimulatedClock(1_700_000_000_000);
  const emitted: AgentEvent[] = [];
  const gatewayController = new AbortController();
  const watches: Array<{
    suspended: boolean;
    changed: (r: Receipt) => void;
    failed: (e: unknown) => void;
  }> = [];
  const client: ContactQueueWatchClient = {
    threadsVersion: 10,
    sessionSignal: gatewayController.signal,
    subscribeCommand(_scope, changed, failed) {
      const watch = { suspended: false, changed, failed };
      watches.push(watch);
      return {
        current: undefined,
        suspend() { watch.suspended = true; },
        resume: async () => undefined,
      };
    },
  };
  const tracker = createContactQueueTracker({
    client: () => client,
    nextHop: () => "gateway",
    now: clock.now,
    emit: event => emitted.push(event),
  });
  try {
    const start = clock.now();
    tracker.watch(PEER, makeReceipt("req-lane-race", "q-lane-race", start), client);
    expect(watches).toHaveLength(1);

    // Relayed owner reconnects behind the same unaborted gateway session:
    // Lane 1 PEER_DIR_DELTA triggers resume(PEER, true) BEFORE Lane 3 SUB_RESET arrives.
    tracker.resume(PEER, true);
    expect(watches).toHaveLength(2);
    expect(watches[0]!.suspended).toBe(true);
    expect(watches[1]!.suspended).toBe(false);

    // Delayed Lane 3 SUB_RESET for the old watch must be ignored and not clear the new watch.
    watches[0]!.failed(E.ERR_PEER_DISCONNECTED);
    expect(watches[1]!.suspended).toBe(false);

    watches[1]!.changed(makeReceipt("req-lane-race", "q-lane-race", start, {
      state: "completed",
      outcome: "cancelled",
      result: { refusalReason: CONTACT_FULL_ACCESS_REFUSAL },
      snapshot: { epoch: 1n, seq: 2n },
    }));
    expect(emitted).toHaveLength(1);
  } finally {
    tracker.dispose();
    clock.restore();
  }
});

it("retains pending contact watch across a transient threadsVersion < 10 route and recovers on v10", () => {
  const clock = createSimulatedClock(1_700_000_000_000);
  const emitted: AgentEvent[] = [];
  const controller = new AbortController();
  let version = 10;
  const watches: Array<{ suspended: boolean; changed: (r: Receipt) => void }> = [];
  const client = (): ContactQueueWatchClient => ({
    threadsVersion: version,
    sessionSignal: controller.signal,
    subscribeCommand(_scope, changed) {
      const watch = { suspended: false, changed };
      watches.push(watch);
      return {
        current: undefined,
        suspend() { watch.suspended = true; },
        resume: async () => undefined,
      };
    },
  });
  const tracker = createContactQueueTracker({
    client,
    nextHop: () => "gateway",
    now: clock.now,
    emit: event => emitted.push(event),
  });
  try {
    const start = clock.now();
    tracker.watch(PEER, makeReceipt("req-transient-v9", "q-transient-v9", start), client());
    expect(watches).toHaveLength(1);

    // Route temporarily fails over through a v9 gateway (or legacy directory row with 0).
    version = 9;
    tracker.resume(PEER, true);
    expect(watches[0]!.suspended).toBe(true);
    expect(watches).toHaveLength(1);

    // Direct or v10 relayed route returns: pending entry must still exist and re-attach.
    version = 10;
    tracker.resume(PEER, true);
    expect(watches).toHaveLength(2);
    watches[1]!.changed(makeReceipt("req-transient-v9", "q-transient-v9", start, {
      state: "dispatched",
      result: { turnId: "t-recovered" },
      snapshot: { epoch: 1n, seq: 2n },
    }));
    expect(emitted).toHaveLength(1);
  } finally {
    tracker.dispose();
    clock.restore();
  }
});
