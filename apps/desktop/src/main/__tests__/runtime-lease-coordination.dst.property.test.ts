import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppRuntimeInstanceRecord,
  MessagingRuntimeLeaseRecord,
  RuntimeLeaseAcquisition,
  RuntimeLeaseStorage,
} from "@pwragent/owner-core/runtime-lease-storage";
import { RuntimeMessagingLeaseCoordinator } from "../runtime-messaging-lease";
import {
  RuntimeFederationLeaseCoordinator,
  type FederationLeaseRuntime,
} from "../runtime-federation-lease";
import type { DesktopMessagingConfig } from "../messaging/messaging-config";
import type { DesktopMessagingRuntime } from "../messaging/messaging-runtime";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

function createInMemoryLeaseStorage(): RuntimeLeaseStorage {
  const instances = new Map<string, AppRuntimeInstanceRecord>();
  const leases = new Map<string, MessagingRuntimeLeaseRecord>();

  const acquire = (
    key: string,
    params: RuntimeLeaseAcquisition,
    onAcquired?: () => void,
    onHeld?: () => void,
  ) => {
    const existing = leases.get(key);
    if (
      existing
      && existing.status === "active"
      && existing.ownerInstanceId !== params.instanceId
    ) {
      const owner = instances.get(existing.ownerInstanceId);
      const alive = owner ? (params.isOwnerAlive?.(owner) ?? true) : false;
      if (alive) {
        onHeld?.();
        return { acquired: false as const, reason: "held" as const, holder: existing };
      }
    }
    const next: MessagingRuntimeLeaseRecord = {
      ownerInstanceId: params.instanceId,
      acquiredAt: existing?.ownerInstanceId === params.instanceId && existing.status === "active"
        ? existing.acquiredAt
        : params.now,
      heartbeatAt: params.now,
      expiresAt: params.now + 60_000,
      status: "active",
    };
    leases.set(key, next);
    onAcquired?.();
    return { acquired: true as const, lease: next };
  };

  const release = (key: string, params: { instanceId: string; now: number }): boolean => {
    const existing = leases.get(key);
    if (!existing || existing.status !== "active" || existing.ownerInstanceId !== params.instanceId) {
      return false;
    }
    leases.set(key, {
      ...existing,
      status: "released",
      releasedAt: params.now,
    });
    return true;
  };

  return {
    recordInstanceStart(params) {
      const record: AppRuntimeInstanceRecord = {
        instanceId: params.instanceId,
        profileName: params.profileName,
        processId: params.processId,
        cwdHint: params.cwd,
        cwdHash: params.cwdHash,
        deviceName: params.deviceName,
        startedAt: params.startedAt,
        heartbeatAt: params.startedAt,
        desiredMessagingEnabled: params.desiredMessagingEnabled,
        effectiveMessagingEnabled: params.effectiveMessagingEnabled ?? false,
        disabledReason: params.disabledReason as AppRuntimeInstanceRecord["disabledReason"],
      };
      instances.set(params.instanceId, record);
      return record;
    },
    getInstance(instanceId) {
      return instances.get(instanceId);
    },
    markDesiredMessaging(params) {
      const existing = instances.get(params.instanceId);
      if (!existing) return;
      instances.set(params.instanceId, {
        ...existing,
        heartbeatAt: params.now,
        desiredMessagingEnabled: params.desiredMessagingEnabled,
        effectiveMessagingEnabled: params.effectiveMessagingEnabled,
        disabledReason: params.disabledReason,
      });
    },
    markInstanceExited(params) {
      const existing = instances.get(params.instanceId);
      if (!existing) return;
      instances.set(params.instanceId, { ...existing, exitedAt: params.now });
    },
    acquireMessagingLease(params) {
      return acquire(
        "messaging",
        params,
        () => {
          const existing = instances.get(params.instanceId);
          if (existing) {
            instances.set(params.instanceId, {
              ...existing,
              heartbeatAt: params.now,
              desiredMessagingEnabled: true,
              effectiveMessagingEnabled: true,
              disabledReason: undefined,
            });
          }
        },
        () => {
          const existing = instances.get(params.instanceId);
          if (existing) {
            instances.set(params.instanceId, {
              ...existing,
              heartbeatAt: params.now,
              desiredMessagingEnabled: true,
              effectiveMessagingEnabled: false,
              disabledReason: "lease_held",
            });
          }
        },
      );
    },
    acquireFederationLease: (params) => acquire("federation", params),
    acquireMcpConnectionsLease: (params) => acquire("mcp_connections", params),
    acquireBackgroundLease: (params) => acquire("background", params),
    acquireFactoryLease: (params) => acquire("factory", params),
    reserveFactoryDispatch: () => true,
    releaseFactoryDispatch: () => true,
    releaseMessagingLease: (params) => release("messaging", params),
    releaseFederationLease: (params) => release("federation", params),
    releaseMcpConnectionsLease: (params) => release("mcp_connections", params),
    releaseBackgroundLease: (params) => release("background", params),
    releaseFactoryLease: (params) => release("factory", params),
    getMessagingLease: () => leases.get("messaging"),
    getFederationLease: () => leases.get("federation"),
    getMcpConnectionsLease: () => leases.get("mcp_connections"),
    getBackgroundLease: () => leases.get("background"),
    getFactoryLease: () => leases.get("factory"),
  };
}

const ENABLED_CONFIG: DesktopMessagingConfig = {
  enabled: true,
  inputDebounceMs: 500,
  toolUpdateDefaultMode: "show_none",
  telegram: {
    channel: "telegram",
    enabled: true,
    botToken: "synthetic-token",
    streamingResponses: false,
    authorizedActorIds: [],
    authorizedSupergroupIds: [],
  },
};

const DISABLED_CONFIG: DesktopMessagingConfig = {
  enabled: false,
  inputDebounceMs: 500,
  toolUpdateDefaultMode: "show_none",
};

const NO_ADAPTERS_CONFIG: DesktopMessagingConfig = {
  enabled: true,
  inputDebounceMs: 500,
  toolUpdateDefaultMode: "show_none",
};

describe("RuntimeMessagingLeaseCoordinator DST", () => {
  it("never leaves messaging running without holding the lease or holding the lease while stopped", async () => {
    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant("applyLatest" as const),
        cfg: fc.constantFrom("enabled" as const, "disabled" as const, "none" as const),
        failApply: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("applyResolved" as const),
        cfg: fc.constantFrom("enabled" as const, "disabled" as const, "none" as const),
        failApply: fc.boolean(),
      }),
      fc.constant({ kind: "disableForSession" as const }),
      fc.constant({ kind: "shutdown" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 2, maxLength: 10 }),
        async (scheduler, ops) => {
          const clock = createSimulatedClock();
          const store = createInMemoryLeaseStorage();
          let enabled = false;
          let lifecycleQueue: Promise<void> = Promise.resolve();
          const enqueue = (fn: () => Promise<void>) => {
            const run = lifecycleQueue.catch(() => undefined).then(fn);
            lifecycleQueue = run.then(() => undefined, () => undefined);
            return run;
          };

          let nextApplyFails = false;
          const runtime = {
            applyConfig: vi.fn((_config: DesktopMessagingConfig) => {
              const shouldFail = nextApplyFails;
              return enqueue(() =>
                scheduler.schedule(Promise.resolve(), "runtime.applyConfig").then(() => {
                  if (shouldFail) {
                    throw new Error("synthetic adapter failure");
                  }
                  enabled = true;
                }),
              );
            }),
            stop: vi.fn(() =>
              enqueue(() =>
                scheduler.schedule(Promise.resolve(), "runtime.stop").then(() => {
                  enabled = false;
                }),
              ),
            ),
            isEnabled: vi.fn(() => enabled),
            failClosedFullAccessPolicy: vi.fn(),
          } as unknown as DesktopMessagingRuntime;

          const coordinator = new RuntimeMessagingLeaseCoordinator({
            instanceId: "inst-dst",
            profileName: "dev",
            processId: 101,
            cwd: "/tmp/dst",
            now: clock.now,
            store,
            processIsAlive: () => true,
          });

          const configFor = (cfg: "enabled" | "disabled" | "none") =>
            cfg === "enabled"
              ? ENABLED_CONFIG
              : cfg === "disabled"
                ? DISABLED_CONFIG
                : NO_ADAPTERS_CONFIG;

          let shutdownCalled = false;
          let pending = 0;
          try {
            for (const [index, op] of ops.entries()) {
              pending += 1;
              const done = () => {
                pending -= 1;
              };
              const launch = () => {
                if (shutdownCalled) {
                  done();
                  return;
                }
                if (op.kind === "applyLatest") {
                  nextApplyFails = op.failApply;
                  const cfg = configFor(op.cfg);
                  void coordinator
                    .applyLatestConfig(runtime, () =>
                      scheduler.schedule(Promise.resolve(cfg), `loadConfig(${op.cfg})`),
                    )
                    .then(done, done);
                } else if (op.kind === "applyResolved") {
                  nextApplyFails = op.failApply;
                  void coordinator
                    .applyResolvedConfig(runtime, configFor(op.cfg))
                    .then(done, done);
                } else if (op.kind === "disableForSession") {
                  void coordinator.disableForSession(runtime).then(done, done);
                } else {
                  shutdownCalled = true;
                  void coordinator.shutdown(runtime).then(done, done);
                }
              };
              if (index === 0) {
                launch();
              } else {
                void scheduler.schedule(Promise.resolve(), `arrive(${op.kind})`).then(launch);
              }
            }

            await drainSchedulerUntil(scheduler, () => pending === 0);

            const snap = coordinator.snapshot();
            const lease = store.getMessagingLease();
            const leaseActive = lease?.status === "active" && lease.ownerInstanceId === "inst-dst";

            // Core single-owner truthfulness invariants:
            // 1. Running adapters must ALWAYS hold an active lease (no split-brain polling).
            // 2. Holding an active lease when settled must correspond to a running runtime.
            expect(runtime.isEnabled()).toBe(snap.leaseHeld);
            expect(snap.leaseHeld).toBe(leaseActive);
            expect(snap.effectiveMessagingEnabled).toBe(runtime.isEnabled());
            if (shutdownCalled) {
              expect(runtime.isEnabled()).toBe(false);
              expect(snap.leaseHeld).toBe(false);
            }
          } finally {
            coordinator.stopRecovery();
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("coalesces a burst of concurrent applyLatestConfig calls into bounded work", async () => {
    const store = createInMemoryLeaseStorage();
    let enabled = false;
    let releaseFirstLoad!: () => void;
    let loadCount = 0;
    let applyCount = 0;

    const runtime = {
      applyConfig: vi.fn(async () => {
        applyCount += 1;
        enabled = true;
      }),
      stop: vi.fn(async () => {
        enabled = false;
      }),
      isEnabled: vi.fn(() => enabled),
      failClosedFullAccessPolicy: vi.fn(),
    } as unknown as DesktopMessagingRuntime;

    const coordinator = new RuntimeMessagingLeaseCoordinator({
      instanceId: "inst-burst",
      profileName: "dev",
      processId: 102,
      cwd: "/tmp/burst",
      now: () => 1_000,
      store,
      processIsAlive: () => true,
    });

    try {
      const firstGate = new Promise<void>((resolve) => {
        releaseFirstLoad = resolve;
      });
      const calls: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i += 1) {
        calls.push(
          coordinator.applyLatestConfig(runtime, async () => {
            loadCount += 1;
            if (i === 0) await firstGate;
            return ENABLED_CONFIG;
          }),
        );
      }
      releaseFirstLoad();
      await Promise.all(calls);
      expect(runtime.isEnabled()).toBe(true);
      expect(coordinator.snapshot().leaseHeld).toBe(true);
      // Superseded config refreshes must not execute 20 sequential runtime applies.
      expect(applyCount).toBeLessThanOrEqual(2);
      expect(loadCount).toBeGreaterThanOrEqual(1);
    } finally {
      coordinator.stopRecovery();
    }
  });

  it("pinned counterexample: disableForSession racing with applyLatestConfig never leaves runtime running without a lease", async () => {
    const store = createInMemoryLeaseStorage();
    let enabled = false;
    let markStopStarted!: () => void;
    const stopStarted = new Promise<void>((resolve) => {
      markStopStarted = resolve;
    });
    let releaseFirstStop!: () => void;
    let stopCalls = 0;
    let lifecycleQueue: Promise<void> = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      const run = lifecycleQueue.catch(() => undefined).then(fn);
      lifecycleQueue = run.then(() => undefined, () => undefined);
      return run;
    };

    const runtime = {
      applyConfig: vi.fn(() =>
        enqueue(async () => {
          enabled = true;
        }),
      ),
      stop: vi.fn(() =>
        enqueue(async () => {
          stopCalls += 1;
          if (stopCalls === 1) {
            markStopStarted();
            await new Promise<void>((resolve) => {
              releaseFirstStop = resolve;
            });
          }
          enabled = false;
        }),
      ),
      isEnabled: vi.fn(() => enabled),
      failClosedFullAccessPolicy: vi.fn(),
    } as unknown as DesktopMessagingRuntime;

    const coordinator = new RuntimeMessagingLeaseCoordinator({
      instanceId: "inst-pinned",
      profileName: "dev",
      processId: 103,
      cwd: "/tmp/pinned",
      now: () => 1_000,
      store,
      processIsAlive: () => true,
    });

    try {
      await coordinator.applyResolvedConfig(runtime, ENABLED_CONFIG);
      expect(runtime.isEnabled()).toBe(true);
      expect(coordinator.snapshot().leaseHeld).toBe(true);

      const disablePromise = coordinator.disableForSession(runtime);
      await stopStarted;
      // While the first stop is still tearing down adapters, re-enable arrives.
      const reenablePromise = coordinator.applyLatestConfig(runtime, async () => ENABLED_CONFIG);
      releaseFirstStop();
      await Promise.all([disablePromise, reenablePromise]);

      expect(runtime.isEnabled()).toBe(true);
      expect(coordinator.snapshot().leaseHeld).toBe(true);
      expect(coordinator.snapshot().effectiveMessagingEnabled).toBe(true);
      expect(store.getMessagingLease()).toMatchObject({
        ownerInstanceId: "inst-pinned",
        status: "active",
      });
    } finally {
      coordinator.stopRecovery();
    }
  });
});

describe("RuntimeFederationLeaseCoordinator DST", () => {
  it("pinned counterexample: older startup-failure cleanup does not release a newer active federation lease", async () => {
    const store = createInMemoryLeaseStorage();
    let releaseStop!: () => void;
    const coordinator = new RuntimeFederationLeaseCoordinator({
      instanceId: "inst-fed-pinned",
      profileName: "dev",
      processId: 202,
      cwd: "/tmp/fed-pinned",
      now: () => 1_000,
      store,
      processIsAlive: () => true,
    });
    const runtime: FederationLeaseRuntime = {
      stop: vi.fn(() => new Promise<void>((resolve) => {
        releaseStop = resolve;
      })),
      restart: vi.fn(async () => {}),
    };

    try {
      await coordinator.applyMode(runtime, "gateway");
      const failCleanup = coordinator.releaseAfterStartupFailure(runtime);
      // While the failed startup's stop() is still running, a newer gateway start succeeds.
      await expect(coordinator.applyMode(runtime, "gateway")).resolves.toMatchObject({
        enabled: true,
      });
      releaseStop();
      await failCleanup;

      expect(coordinator.snapshot().leaseHeld).toBe(true);
      expect(coordinator.snapshot().disabledReasonKind).toBeUndefined();
      expect(store.getFederationLease()).toMatchObject({
        ownerInstanceId: "inst-fed-pinned",
        status: "active",
      });
    } finally {
      coordinator.stopRecovery();
    }
  });
  it("never lets an older startup-failure cleanup release a newer active federation lease", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.constantFrom("enable" as const, "disable" as const, "failCleanup" as const),
          { minLength: 2, maxLength: 8 },
        ),
        async (scheduler, ops) => {
          const clock = createSimulatedClock();
          const store = createInMemoryLeaseStorage();
          const coordinator = new RuntimeFederationLeaseCoordinator({
            instanceId: "inst-fed",
            profileName: "dev",
            processId: 201,
            cwd: "/tmp/fed",
            now: clock.now,
            store,
            processIsAlive: () => true,
          });
          const runtime: FederationLeaseRuntime = {
            stop: vi.fn(() => scheduler.schedule(Promise.resolve(), "fed.stop")),
            restart: vi.fn(() => scheduler.schedule(Promise.resolve(), "fed.restart")),
          };

          let expectedEnabled = false;
          let pending = 0;
          try {
            for (const op of ops) {
              pending += 1;
              const done = () => {
                pending -= 1;
              };
              if (op === "enable") {
                expectedEnabled = true;
                void coordinator.applyMode(runtime, "gateway").then(done, done);
              } else if (op === "disable") {
                expectedEnabled = false;
                void coordinator.applyMode(runtime, "disabled").then(done, done);
              } else {
                expectedEnabled = false;
                void coordinator.releaseAfterStartupFailure(runtime).then(done, done);
              }
            }

            await drainSchedulerUntil(scheduler, () => pending === 0);

            const snap = coordinator.snapshot();
            const lease = store.getFederationLease();
            const leaseActive = lease?.status === "active" && lease.ownerInstanceId === "inst-fed";
            expect(snap.leaseHeld).toBe(expectedEnabled);
            expect(leaseActive).toBe(expectedEnabled);
            if (expectedEnabled) {
              expect(snap.disabledReasonKind).toBeUndefined();
            }
          } finally {
            coordinator.stopRecovery();
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });
});
