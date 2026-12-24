import fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import { ThreadDependencyStore } from "@pwragent/sqlite-storage/thread-dependency-store";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import {
  AUTO_REGISTERED_CONTINUATION_NEXT_STEP,
  createResourceCheckoutToolHandler,
  defaultCheckoutContinuation,
} from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";

/**
 * Single-process DST harness over the real checkout authority, real SQLite
 * ThreadDependencyStore, real ThreadDependencyCoordinator, and real
 * resource-checkout agent tool handler.
 */
function openHarness(scheduler?: fc.Scheduler, options?: {
  liveSubscribe?: boolean;
  onChanged?: () => Promise<void>;
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-checkout-dst-"));
  const clock = createSimulatedClock(1_800_000_000_000);
  const stateDb = StateDb.open(path.join(root, "state.db"));
  const dependencyStore = new ThreadDependencyStore(stateDb.raw);
  const service = new DesktopResourceCheckoutService({
    viewer: { instanceId: "owner", instanceLabel: "Owner", profile: "default", machineId: "host" },
    machineStore: openResourceCheckoutStore(path.join(root, "machine.db"), "host"),
    machineCpuCount: 4,
    bindings: [],
    now: () => clock.now(),
    requestPeer: async () => { throw new Error("No peers"); },
    warn: () => {},
  });
  const resourceId = service.localMachineResourceId();
  const wakes: Array<{ threadId: string; text: string }> = [];
  const registerCalls = vi.fn<
    (context: AgentToolCallContext, resId: string, key: string, continuation: string) => Promise<unknown>
  >();
  const withdrawCalls = vi.fn<(context: AgentToolCallContext, resId: string) => Promise<void>>();
  const pendingChecks = new Set<Promise<void>>();
  const triggerLiveCheck = () => {
    const check = coordinator.checkResourceCheckouts().finally(() => { pendingChecks.delete(check); });
    pendingChecks.add(check);
  };

  const coordinator = new ThreadDependencyCoordinator({
    store: dependencyStore,
    now: () => clock.now(),
    readThread: async () => ({ turns: [], prs: [] }),
    hasDeliveryReceipt: (item) => dependencyStore.hasDeliveryReceipt(item),
    observeResourceCheckout: async (item) => {
      const checkout = item.conditions[0]?.resourceCheckout;
      if (!checkout) return undefined;
      const status = await service.status(service.threadActor(item.backend, item.threadId), checkout.resourceId, checkout.requestKey);
      if (!status || !status.state || status.state === "queued") return undefined;
      if (status.state === "ended") return { state: "failed", reason: "Checkout ended." };
      return { state: "satisfied", reason: `Granted allocation ${status.allocationId}.` };
    },
    submit: async (entry) => {
      wakes.push({ threadId: entry.threadId, text: entry.input[0]?.text ?? "" });
      return { status: "started", turnId: `wake-${wakes.length}` };
    },
    changed: async () => {
      if (options?.liveSubscribe) triggerLiveCheck();
      await options?.onChanged?.();
    },
  });
  const unsubscribe = options?.liveSubscribe ? service.subscribe(() => triggerLiveCheck()) : undefined;

  const schedule = <T>(label: string, run: () => Promise<T>): Promise<T> =>
    scheduler ? scheduler.schedule(Promise.resolve(), label).then(run) : run();

  const handle = createResourceCheckoutToolHandler(
    service,
    (context, resId, key, continuation) => {
      registerCalls(context, resId, key, continuation);
      return schedule(`register:${key}`, () => coordinator.manage({
        action: "create",
        backend: context.backend,
        threadId: context.threadId,
        continuation,
        brief: true,
        conditions: [{
          backend: context.backend,
          threadId: "",
          when: "resource_checkout",
          resourceCheckout: { resourceId: resId, requestKey: key },
        }],
      }, undefined, "owner:resource-checkout"));
    },
    undefined,
    {
      ending: (context, resId) => coordinator.beginResourceCheckoutWithdrawal(context, resId),
      ended: (context, resId) => {
        withdrawCalls(context, resId);
        return schedule(`withdraw:${context.threadId}`, () =>
          coordinator.withdrawEndedResourceCheckouts(context, resId));
      },
      registered: (context, resId, key) =>
        coordinator.hasResourceCheckoutContinuation(context, resId, key),
    },
  );

  const ctx = (threadId: string) => ({ backend: "codex", threadId }) as unknown as AgentToolCallContext;

  return {
    resourceId,
    clock,
    service,
    dependencyStore,
    coordinator,
    handle,
    ctx,
    wakes,
    registerCalls,
    withdrawCalls,
    async flushLiveChecks() {
      while (pendingChecks.size > 0) await Promise.all([...pendingChecks]);
    },
    async close() {
      unsubscribe?.();
      await Promise.all([...pendingChecks]);
      await service.close();
      stateDb.close();
      clock.restore();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("DST + MBT audit: automatic checkout wake continuations", () => {
  it("never claims continuationRegistered or fires a spurious failure wake when replaying an ended request key", async () => {
    const h = openHarness();
    try {
      const holder = h.ctx("holder");
      const waiter = h.ctx("waiter");
      // Occupy the entire 4-CPU pool so waiter queues.
      const held = await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold-1", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
      }, holder) as { outcome: string; allocationId: string; generation: number };
      expect(held.outcome).toBe("granted");

      const first = await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "req-1", purpose: "Focused checks", expectedDurationMs: 60_000, units: 4 },
      }, waiter) as { outcome: string; queueEntryId: string; continuationRegistered?: boolean; next?: string };
      expect(first).toMatchObject({
        outcome: "queued",
        continuationRegistered: true,
        next: AUTO_REGISTERED_CONTINUATION_NEXT_STEP,
      });
      expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "req-1")).toBe(true);

      // Cancel the queued request: its continuation is withdrawn cleanly.
      const cancelled = await h.handle("resource_checkout_action", {
        action: { kind: "cancel_request", resourceId: h.resourceId, idempotencyKey: "cancel-1", queueEntryId: first.queueEntryId },
      }, waiter) as { outcome: string };
      expect(cancelled.outcome).toBe("accepted");
      expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "req-1")).toBe(false);

      // Idempotent replay of the original request key after cancellation must NOT
      // report continuationRegistered: true or wake the thread.
      const replay = await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "req-1", purpose: "Focused checks", expectedDurationMs: 60_000, units: 4 },
      }, waiter) as { outcome: string; continuationRegistered?: boolean; next?: string };
      expect(replay.outcome).toBe("queued");
      expect(replay.continuationRegistered).toBeUndefined();
      expect(replay.next).toBeUndefined();
      await h.coordinator.checkResourceCheckouts();
      expect(h.wakes).toEqual([]);
    } finally {
      await h.close();
    }
  });

  // Pinned counterexample from DST sweep (seed -614941754): withdraw resolves
  // before the racing request's async registerContinuation settles.
  it("pinned: withdraws a late registration when cancel_request finishes first", async () => {
    let releaseRegister: (() => void) | undefined;
    const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve; });
    const h = openHarness();
    const gatedHandle = createResourceCheckoutToolHandler(
      h.service,
      async (context, resId, key, continuation) => {
        await registerGate;
        return await h.coordinator.manage({
          action: "create",
          backend: context.backend,
          threadId: context.threadId,
          continuation,
          brief: true,
          conditions: [{
            backend: context.backend,
            threadId: "",
            when: "resource_checkout",
            resourceCheckout: { resourceId: resId, requestKey: key },
          }],
        }, undefined, "owner:resource-checkout");
      },
      undefined,
      {
        ended: (context, resId) => h.coordinator.withdrawEndedResourceCheckouts(context, resId),
        registered: (context, resId, key) => h.coordinator.hasResourceCheckoutContinuation(context, resId, key),
      },
    );
    try {
      const holder = h.ctx("holder");
      const waiter = h.ctx("waiter");
      await gatedHandle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
      }, holder);
      const req = gatedHandle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "late-reg", purpose: "Late", expectedDurationMs: 60_000, units: 4 },
      }, waiter);
      await Promise.resolve();
      await Promise.resolve();
      const queueEntryId = h.service.read().resources[0]!.queue[0]!.queueEntryId;
      // Cancel completes its withdraw pass while register is still paused.
      await gatedHandle("resource_checkout_action", {
        action: { kind: "cancel_request", resourceId: h.resourceId, idempotencyKey: "late-cancel", queueEntryId },
      }, waiter);
      releaseRegister?.();
      const res = await req as { continuationRegistered?: boolean };
      expect(res.continuationRegistered).toBeUndefined();
      await h.coordinator.checkResourceCheckouts();
      expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "late-reg")).toBe(false);
      expect(h.wakes).toEqual([]);
    } finally {
      await h.close();
    }
  });

  // Regression for review P1: parallel release(old) + request(new) in one batch
  // bumps the per-resource end epoch for old, but must still auto-register new.
  it("still registers auto-wake on a new queued request issued in parallel with releasing an older grant", async () => {
    const h = openHarness();
    try {
      const other = h.ctx("other");
      const thread = h.ctx("thread");
      // Each thread holds 2 of 4 CPUs.
      const otherGrant = await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "other-hold", purpose: "Other", expectedDurationMs: 60_000, units: 2 },
      }, other) as { outcome: string; allocationId: string; generation: number };
      const ownGrant = await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "own-old", purpose: "Old", expectedDurationMs: 60_000, units: 2 },
      }, thread) as { outcome: string; allocationId: string; generation: number };
      expect(otherGrant.outcome).toBe("granted");
      expect(ownGrant.outcome).toBe("granted");

      // Issue release(ownOld) and request(ownNew for 4 CPUs) concurrently in one batch.
      // Because other still holds 2 CPUs, ownNew queues even after ownOld is released.
      const [releaseRes, requestRes] = await Promise.all([
        h.handle("resource_checkout_action", {
          action: {
            kind: "release", resourceId: h.resourceId, idempotencyKey: "rel-old",
            allocationId: ownGrant.allocationId, generation: ownGrant.generation,
          },
        }, thread) as Promise<{ outcome: string }>,
        h.handle("resource_checkout_action", {
          action: {
            kind: "request", resourceId: h.resourceId, idempotencyKey: "own-new",
            purpose: "Next checks", expectedDurationMs: 60_000, units: 4,
            continuation: "Run full checks after 4 CPUs are granted.",
          },
        }, thread) as Promise<{ outcome: string; continuationRegistered?: boolean; next?: string }>,
      ]);
      expect(releaseRes.outcome).toBe("accepted");
      expect(requestRes).toMatchObject({
        outcome: "queued",
        continuationRegistered: true,
        next: AUTO_REGISTERED_CONTINUATION_NEXT_STEP,
      });
      expect(h.coordinator.hasResourceCheckoutContinuation(thread, h.resourceId, "own-new")).toBe(true);

      // Releasing other's 2 CPUs promotes own-new and wakes thread with its plan.
      await h.handle("resource_checkout_action", {
        action: {
          kind: "release", resourceId: h.resourceId, idempotencyKey: "rel-other",
          allocationId: otherGrant.allocationId, generation: otherGrant.generation,
        },
      }, other);
      await h.coordinator.checkResourceCheckouts();
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]!.threadId).toBe("thread");
      expect(h.wakes[0]!.text).toContain("Run full checks after 4 CPUs are granted.");
    } finally {
      await h.close();
    }
  });

  // Regression for review P2: cancel_request firing service.subscribe while
  // createLocked awaits changed(item) must never fire a spurious failure wake.
  it("never fires a spurious failure wake when cancel_request fires live subscribe during createLocked's changed await", async () => {
    let releaseChanged: (() => void) | undefined;
    let changedHit: (() => void) | undefined;
    const changedEntered = new Promise<void>((resolve) => { changedHit = resolve; });
    const changedGate = new Promise<void>((resolve) => { releaseChanged = resolve; });
    let gateOnce = true;

    const h = openHarness(undefined, {
      liveSubscribe: true,
      onChanged: async () => {
        if (!gateOnce) return;
        gateOnce = false;
        changedHit?.();
        await changedGate;
      },
    });
    try {
      const holder = h.ctx("holder");
      const waiter = h.ctx("waiter");
      await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
      }, holder);

      const reqPromise = h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "mid-changed", purpose: "Mid", expectedDurationMs: 60_000, units: 4 },
      }, waiter);

      await changedEntered;
      const queueEntryId = h.service.read().resources[0]!.queue[0]!.queueEntryId;
      // Cancel while createLocked still holds serialize awaiting changed(item).
      // service.subscribe synchronously triggers checkResourceCheckouts()!
      const cancelPromise = h.handle("resource_checkout_action", {
        action: { kind: "cancel_request", resourceId: h.resourceId, idempotencyKey: "cancel-mid", queueEntryId },
      }, waiter);

      releaseChanged?.();
      await Promise.all([reqPromise, cancelPromise]);
      await h.flushLiveChecks();
      await h.coordinator.checkResourceCheckouts();
      expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "mid-changed")).toBe(false);
      expect(h.wakes).toEqual([]);
    } finally {
      releaseChanged?.();
      await h.close();
    }
  });

  it("never leaves a zombie failure wake when cancel_request races with async continuation registration", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (scheduler) => {
        const h = openHarness(scheduler, { liveSubscribe: true });
        try {
          const holder = h.ctx("holder");
          const waiter = h.ctx("waiter");
          await h.handle("resource_checkout_action", {
            action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
          }, holder);

          let requestSettled = false;
          let cancelSettled = false;
          const requestPromise = h.handle("resource_checkout_action", {
            action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "race-req", purpose: "Race", expectedDurationMs: 60_000, units: 4 },
          }, waiter).finally(() => { requestSettled = true; });

          // Yield once so requestPromise finishes service.perform and enqueues register
          // on the scheduler, then race cancel_request concurrently.
          await Promise.resolve();
          await Promise.resolve();
          const queueEntryId = h.service.read().resources[0]!.queue[0]!.queueEntryId;

          const cancelPromise = h.handle("resource_checkout_action", {
            action: { kind: "cancel_request", resourceId: h.resourceId, idempotencyKey: "race-cancel", queueEntryId },
          }, waiter).finally(() => { cancelSettled = true; });

          await Promise.resolve();
          await Promise.resolve();
          await drainSchedulerUntil(scheduler, () => requestSettled && cancelSettled);
          await Promise.all([requestPromise, cancelPromise]);
          await h.flushLiveChecks();
          await h.coordinator.checkResourceCheckouts();

          // Universal invariants: no active wait remains and the thread is never
          // woken for its own cancellation.
          expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "race-req")).toBe(false);
          expect(h.wakes).toEqual([]);
        } finally {
          await h.close();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("preserves exact-once wake and refines continuation text across arbitrary request/wait/retry/promote/cancel sequences", async () => {
    type Op =
      | { kind: "request"; continuation?: string }
      | { kind: "legacyWait"; continuation: string }
      | { kind: "releaseHolder" }
      | { kind: "cancelWaiter" }
      | { kind: "check" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("request" as const),
        continuation: fc.option(fc.constantFrom("Run focused tests", "Run full verification"), { nil: undefined }),
      }),
      fc.record({
        kind: fc.constant("legacyWait" as const),
        continuation: fc.constantFrom("Legacy refined plan A", "Legacy refined plan B"),
      }),
      fc.constant({ kind: "releaseHolder" as const }),
      fc.constant({ kind: "cancelWaiter" as const }),
      fc.constant({ kind: "check" as const }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 2, maxLength: 10, size: "max" }), async (ops) => {
        const h = openHarness();
        try {
          const holder = h.ctx("holder");
          const waiter = h.ctx("waiter");
          const held = await h.handle("resource_checkout_action", {
            action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
          }, holder) as { allocationId: string; generation: number };

          let holderReleased = false;
          let waiterState: "none" | "queued" | "granted" | "cancelled" = "none";
          let queueEntryId: string | undefined;
          let expectedContinuation = defaultCheckoutContinuation(h.resourceId, "Check work");
          let wakeDelivered = false;

          for (const op of ops) {
            if (op.kind === "request") {
              const res = await h.handle("resource_checkout_action", {
                action: {
                  kind: "request",
                  resourceId: h.resourceId,
                  idempotencyKey: "k-model",
                  purpose: "Check work",
                  expectedDurationMs: 60_000,
                  units: 4,
                  ...(op.continuation !== undefined ? { continuation: op.continuation } : {}),
                },
              }, waiter) as { outcome: string; queueEntryId?: string; continuationRegistered?: boolean };

              if (waiterState === "none") {
                if (holderReleased) {
                  expect(res.outcome).toBe("granted");
                  waiterState = "granted";
                } else {
                  expect(res.outcome).toBe("queued");
                  expect(res.continuationRegistered).toBe(true);
                  waiterState = "queued";
                  queueEntryId = res.queueEntryId;
                  if (op.continuation !== undefined) expectedContinuation = op.continuation;
                }
              } else if (waiterState === "queued") {
                expect(res.continuationRegistered).toBe(true);
                if (op.continuation !== undefined) expectedContinuation = op.continuation;
              } else if (waiterState === "granted" && !wakeDelivered && res.continuationRegistered) {
                if (op.continuation !== undefined) expectedContinuation = op.continuation;
              } else if (waiterState === "cancelled") {
                expect(res.continuationRegistered).toBeUndefined();
              }
            } else if (op.kind === "legacyWait") {
              if (waiterState !== "queued") continue;
              await h.handle("resource_checkout_wait", {
                resourceId: h.resourceId,
                idempotencyKey: "k-model",
                continuation: op.continuation,
              }, waiter);
              expectedContinuation = op.continuation;
            } else if (op.kind === "releaseHolder") {
              if (holderReleased) continue;
              holderReleased = true;
              await h.handle("resource_checkout_action", {
                action: {
                  kind: "release",
                  resourceId: h.resourceId,
                  idempotencyKey: "rel-hold",
                  allocationId: held.allocationId,
                  generation: held.generation,
                },
              }, holder);
              if (waiterState === "queued") waiterState = "granted";
            } else if (op.kind === "cancelWaiter") {
              if (waiterState !== "queued" || !queueEntryId) continue;
              await h.handle("resource_checkout_action", {
                action: {
                  kind: "cancel_request",
                  resourceId: h.resourceId,
                  idempotencyKey: "cancel-waiter",
                  queueEntryId,
                },
              }, waiter);
              waiterState = "cancelled";
            } else if (op.kind === "check") {
              await h.coordinator.checkResourceCheckouts();
              if (waiterState === "granted" && h.wakes.length === 1) wakeDelivered = true;
            }

            // State invariants after every step:
            if (waiterState === "queued") {
              expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "k-model")).toBe(true);
              expect(h.dependencyStore.list("codex", "waiter")).toHaveLength(1);
            }
            if (waiterState === "cancelled") {
              expect(h.coordinator.hasResourceCheckoutContinuation(waiter, h.resourceId, "k-model")).toBe(false);
              expect(h.wakes).toEqual([]);
            }
            if (wakeDelivered) {
              expect(h.wakes).toHaveLength(1);
              expect(h.wakes[0]!.text).toContain(expectedContinuation);
            }
            expect(h.wakes.length).toBeLessThanOrEqual(1);
          }
        } finally {
          await h.close();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("keeps retry continuation writes and status probes O(1) across repeated identical requests", async () => {
    const h = openHarness();
    try {
      await h.handle("resource_checkout_action", {
        action: { kind: "request", resourceId: h.resourceId, idempotencyKey: "hold", purpose: "Hold", expectedDurationMs: 60_000, units: 4 },
      }, h.ctx("holder"));
      const statusSpy = vi.spyOn(h.service, "status");
      for (const retries of [1, 10, 40]) {
        const waiter = h.ctx(`waiter-${retries}`);
        h.registerCalls.mockClear();
        statusSpy.mockClear();
        for (let i = 0; i < retries; i++) {
          const res = await h.handle("resource_checkout_action", {
            action: { kind: "request", resourceId: h.resourceId, idempotencyKey: `scale-${retries}`, purpose: "Scale", expectedDurationMs: 60_000, units: 4 },
          }, waiter) as { continuationRegistered?: boolean };
          expect(res.continuationRegistered).toBe(true);
        }
        // Only the first request writes to thread_dependencies; retries are O(1) no-ops
        // (at most 2 status probes on the initial registration: handler + createLocked liveness check).
        expect(h.registerCalls).toHaveBeenCalledTimes(1);
        expect(statusSpy.mock.calls.length).toBeLessThanOrEqual(2);
      }
    } finally {
      await h.close();
    }
  });
});
