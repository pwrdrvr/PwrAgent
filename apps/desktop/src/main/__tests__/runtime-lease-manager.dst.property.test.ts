import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  RuntimeLeaseManager,
  type RuntimeLeaseClaim,
  type RuntimeLeaseKind,
} from "@pwragent/owner-core/runtime-lease-manager";
import { RUNTIME_LEASE_DEAD_OWNER_GRACE_MS } from "@pwragent/owner-core/runtime-lease-storage";
import { AppRuntimeInstanceStore } from "@pwragent/sqlite-storage/app-runtime-instance-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const ALL_KINDS: readonly RuntimeLeaseKind[] = [
  "messaging",
  "federation",
  "mcp_connections",
  "background",
  "factory",
];

type SimOp =
  | { kind: "acquire"; instanceIdx: number; leaseKind: RuntimeLeaseKind; claim: RuntimeLeaseClaim }
  | { kind: "release"; instanceIdx: number; leaseKind: RuntimeLeaseKind; claim: RuntimeLeaseClaim }
  | { kind: "checkRetryAndAcquire"; instanceIdx: number; leaseKind: RuntimeLeaseKind }
  | { kind: "crash"; instanceIdx: number; proveKernelExit: boolean }
  | { kind: "markExited"; instanceIdx: number }
  | { kind: "reboot" }
  | { kind: "clockJump"; deltaMs: number };

const leaseKindArb = fc.constantFrom<RuntimeLeaseKind>(...ALL_KINDS);
const claimArb = fc.constantFrom<RuntimeLeaseClaim>("runtime", "thread_owner");

it("observes another process's takeover before a suspended Factory dispatch resumes", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new AppRuntimeInstanceStore(db);
    const manager = (instanceId: string, processId: number, deviceName: string) => new RuntimeLeaseManager({
      store, instanceId, processId, deviceName, profileName: "default", cwd: "/repo", startedAt: 100,
      now: () => 100, systemBootedAt: 0, runtimeIdentityIsAlive: () => true,
    });
    const original = manager("original", 101, "Studio Mac");
    const replacement = manager("replacement", 102, "MacBook");
    const staleViewer = manager("stale", 103, "Stale viewer");
    expect(original.acquire("factory").acquired).toBe(true);
    expect(original.acquire("messaging").acquired).toBe(true);
    expect(original.acquire("federation").acquired).toBe(true);
    expect(original.acquire("federation", "thread_owner").acquired).toBe(true);
    expect(replacement.acquire("factory")).toMatchObject({ acquired: false, holder: { deviceName: "Studio Mac" } });
    expect(replacement.takeOverFactoryLease("original")).toMatchObject({ acquired: false, blocker: "provider_owner" });
    // Turning off Federation releases the network claim only.
    expect(original.release("federation")).toBe(false);
    expect(replacement.takeOverFactoryLease("original")).toMatchObject({ acquired: false, blocker: "provider_owner" });
    expect(original.release("federation", "thread_owner")).toBe(true);

    const scheduler = fc.schedulerFor([1]);
    const dispatch = scheduler.schedule(Promise.resolve(), "old owner finishes preparing").then(() =>
      original.snapshot("factory").leaseHeld);
    expect(replacement.takeOverFactoryLease("original").acquired).toBe(true);
    expect(staleViewer.takeOverFactoryLease("original").acquired).toBe(false);
    await scheduler.waitAll();
    expect(await dispatch).toBe(false);
    expect(original.snapshot("messaging").leaseHeld).toBe(true);
    expect(original.release("factory")).toBe(false);
    expect(original.acquire("federation", "thread_owner").acquired).toBe(true);
    expect(replacement.takeOverFactoryLease("original")).toMatchObject({ acquired: false, blocker: "provider_owner" });
    expect(replacement.snapshot("factory").leaseHeld).toBe(true);
  } finally {
    db.close();
  }
});

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("acquire" as const),
      instanceIdx: fc.integer({ min: 0, max: 2 }),
      leaseKind: leaseKindArb,
      claim: claimArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("release" as const),
      instanceIdx: fc.integer({ min: 0, max: 2 }),
      leaseKind: leaseKindArb,
      claim: claimArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("checkRetryAndAcquire" as const),
      instanceIdx: fc.integer({ min: 0, max: 2 }),
      leaseKind: leaseKindArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("crash" as const),
      instanceIdx: fc.integer({ min: 0, max: 2 }),
      proveKernelExit: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("markExited" as const),
      instanceIdx: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.constant({ kind: "reboot" as const }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("clockJump" as const),
      deltaMs: fc.constantFrom(-120_000, -10_000, 15_000, 65_000),
    }),
  },
);

describe("RuntimeLeaseManager + AppRuntimeInstanceStore DST", () => {
  it("preserves single-owner exclusion, retry convergence without write storms, exited fencing, and bounded dead-owner grace across clock jumps and reboots", () => {
    const db = openInMemoryStateDb();
    try {
      fc.assert(
        fc.property(fc.array(opArb, { minLength: 8, maxLength: 32 }), (ops) => {
          db.raw.exec("DELETE FROM messaging_runtime_lease; DELETE FROM app_runtime_instances;");
          const store = new AppRuntimeInstanceStore(db);

          let nowMs = 1_700_000_000_000;
          let systemBootedAt = nowMs - 600_000;
          let generation = 0;

          const aliveByInstanceId = new Set<string>();
          const exitedByKernel = new Set<string>();
          const managers: Array<{ id: string; manager: RuntimeLeaseManager; exited: boolean }> = [];

          const spawnInstance = (slot: number): { id: string; manager: RuntimeLeaseManager; exited: boolean } => {
            generation += 1;
            const id = `inst-${slot}-${generation}`;
            aliveByInstanceId.add(id);
            const manager = new RuntimeLeaseManager({
              instanceId: id,
              profileName: "default",
              processId: 1000 + generation,
              startedAt: nowMs,
              cwd: `/tmp/cwd-${slot}`,
              now: () => nowMs,
              store,
              runtimeIdentityIsAlive: (owner) => aliveByInstanceId.has(owner.instanceId),
              systemBootedAt,
              exitedInstanceIds: exitedByKernel,
            });
            const entry = { id, manager, exited: false };
            managers[slot] = entry;
            return entry;
          };

          for (let i = 0; i < 3; i += 1) {
            spawnInstance(i);
          }

          for (const op of ops) {
            switch (op.kind) {
              case "acquire": {
                const entry = managers[op.instanceIdx]!;
                const result = entry.manager.acquire(op.leaseKind, op.claim);
                // Exited instance must never report holding or acquiring a lease.
                if (entry.exited) {
                  expect(result.acquired, `Exited instance ${entry.id} acquired ${op.leaseKind}`).toBe(false);
                }
                break;
              }
              case "release": {
                const entry = managers[op.instanceIdx]!;
                entry.manager.release(op.leaseKind, op.claim);
                break;
              }
              case "checkRetryAndAcquire": {
                const entry = managers[op.instanceIdx]!;
                if (entry.exited || !aliveByInstanceId.has(entry.id)) break;
                const shouldRetry = entry.manager.shouldRetryAcquisition(op.leaseKind);
                if (shouldRetry) {
                  const result = entry.manager.acquire(op.leaseKind, "runtime");
                  if (!result.acquired) {
                    // I2: No infinite retry storm — after a denied acquire at `nowMs`,
                    // shouldRetryAcquisition at the SAME timestamp MUST be false.
                    expect(
                      entry.manager.shouldRetryAcquisition(op.leaseKind),
                      `Retry storm on ${op.leaseKind}: shouldRetryAcquisition remained true after denied acquire at now=${nowMs}`,
                    ).toBe(false);
                  }
                }
                break;
              }
              case "crash": {
                const entry = managers[op.instanceIdx]!;
                aliveByInstanceId.delete(entry.id);
                if (op.proveKernelExit) {
                  exitedByKernel.add(entry.id);
                }
                spawnInstance(op.instanceIdx);
                break;
              }
              case "markExited": {
                const entry = managers[op.instanceIdx]!;
                entry.manager.markExited();
                entry.exited = true;
                aliveByInstanceId.delete(entry.id);
                // Exited instance must immediately stop claiming leaseHeld in snapshot().
                for (const kind of ALL_KINDS) {
                  expect(
                    entry.manager.snapshot(kind).leaseHeld,
                    `Exited instance ${entry.id} still reports leaseHeld=true for ${kind}`,
                  ).toBe(false);
                }
                break;
              }
              case "reboot": {
                // Simulate OS reboot: all prior instances die and boot timestamp moves forward.
                for (const entry of managers) {
                  aliveByInstanceId.delete(entry.id);
                }
                nowMs += 30_000;
                systemBootedAt = nowMs;
                for (let i = 0; i < 3; i += 1) {
                  spawnInstance(i);
                }
                break;
              }
              case "clockJump": {
                nowMs += op.deltaMs;
                break;
              }
            }

            // I1: Single-owner mutual exclusion across all live managers for every lease kind.
            for (const kind of ALL_KINDS) {
              const holders = managers.filter((m) => m.manager.snapshot(kind).leaseHeld);
              expect(
                holders.map((h) => h.id),
                `Multiple instances claim leaseHeld for ${kind}`,
              ).toHaveLength(holders.length <= 1 ? holders.length : 1);
            }
          }

          // I3: Dead-owner grace must never exceed RUNTIME_LEASE_DEAD_OWNER_GRACE_MS from `nowMs`,
          // even after a backward wall-clock jump.
          const liveChallenger = managers.find((m) => !m.exited && aliveByInstanceId.has(m.id));
          if (liveChallenger) {
            for (const kind of ALL_KINDS) {
              const lease = kind === "messaging"
                ? store.getMessagingLease()
                : kind === "federation"
                  ? store.getFederationLease()
                  : kind === "mcp_connections"
                    ? store.getMcpConnectionsLease()
                    : kind === "factory" ? store.getFactoryLease() : store.getBackgroundLease();
              if (!lease || lease.status !== "active") continue;
              const owner = store.getInstance(lease.ownerInstanceId);
              if (owner && aliveByInstanceId.has(owner.instanceId) && owner.exitedAt === undefined) continue;
              // Observe dead owner once at current clock, then advance by grace + 1ms:
              // challenger MUST succeed (even if wall clock jumped backward earlier).
              liveChallenger.manager.acquire(kind, "runtime");
              nowMs += RUNTIME_LEASE_DEAD_OWNER_GRACE_MS + 1;
              const reclaimed = liveChallenger.manager.acquire(kind, "runtime");
              expect(
                reclaimed.acquired,
                `Failed to reclaim dead-owner ${kind} lease after grace+1ms (now=${nowMs})`,
              ).toBe(true);
            }
          }
        }),
        { numRuns: 5 },
      );
    } finally {
      db.close();
    }
  });

  it("fences markExited() against re-acquiring or claiming leaseHeld even when called before first acquire", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new AppRuntimeInstanceStore(db);
      const nowMs = 1_700_000_000_000;
      const alive = new Set(["inst-1", "inst-2"]);

      const unrecorded = new RuntimeLeaseManager({
        instanceId: "inst-1",
        profileName: "default",
        processId: 1001,
        startedAt: nowMs,
        cwd: "/Users/alice/private/secret-workspace",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });
      unrecorded.markExited();
      const exitedAcquire = unrecorded.acquire("messaging");
      expect(exitedAcquire.acquired).toBe(false);
      if (!exitedAcquire.acquired) {
        expect(exitedAcquire.holder.cwdHint).toBe("secret-workspace");
      }
      expect(unrecorded.snapshot("messaging").leaseHeld).toBe(false);

      // Post-exit recordMessagingState / ensureInstanceRecorded must not resurrect an exited_at=NULL row.
      unrecorded.recordMessagingState({
        desiredMessagingEnabled: false,
        effectiveMessagingEnabled: false,
      });
      unrecorded.ensureInstanceRecorded();
      unrecorded.markExited();
      expect(store.getInstance("inst-1")).toBeUndefined();

      const recorded = new RuntimeLeaseManager({
        instanceId: "inst-2",
        profileName: "default",
        processId: 1002,
        startedAt: nowMs,
        cwd: "/tmp/b",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });
      expect(recorded.acquire("federation", "runtime").acquired).toBe(true);
      recorded.markExited();
      expect(recorded.snapshot("federation").leaseHeld).toBe(false);
      expect(recorded.acquire("federation", "thread_owner").acquired).toBe(false);
    } finally {
      db.close();
    }
  });

  it("reclaims a conclusively gone owner immediately even after a backward wall-clock jump (including mcp_connections)", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new AppRuntimeInstanceStore(db);
      let nowMs = 1_700_000_000_000;
      const alive = new Set(["owner-1", "challenger-1"]);
      const kernelExited = new Set<string>();

      const owner1 = new RuntimeLeaseManager({
        instanceId: "owner-1",
        profileName: "default",
        processId: 2001,
        startedAt: nowMs,
        cwd: "/tmp/a",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });
      expect(owner1.acquire("mcp_connections").acquired).toBe(true);

      // Owner-1 exits (recording exitedAt = nowMs), then NTP jumps the clock backward by 5 minutes,
      // and kernel lock evidence proves owner-1 is conclusively gone.
      owner1.markExited();
      alive.delete("owner-1");
      kernelExited.add("owner-1");
      nowMs -= 5 * 60_000;

      const challenger = new RuntimeLeaseManager({
        instanceId: "challenger-1",
        profileName: "default",
        processId: 2002,
        startedAt: nowMs,
        cwd: "/tmp/b",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
        exitedInstanceIds: kernelExited,
      });
      expect(challenger.shouldRetryAcquisition("mcp_connections")).toBe(true);
      expect(challenger.acquire("mcp_connections").acquired).toBe(true);
    } finally {
      db.close();
    }
  });

  it("re-anchors dead-owner grace on a backward wall-clock jump so reclamation never stalls past 60s", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new AppRuntimeInstanceStore(db);
      let nowMs = 1_700_000_000_000;
      const alive = new Set(["owner-1", "challenger-1"]);

      const owner1 = new RuntimeLeaseManager({
        instanceId: "owner-1",
        profileName: "default",
        processId: 3001,
        startedAt: nowMs,
        cwd: "/tmp/a",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });
      expect(owner1.acquire("background").acquired).toBe(true);
      owner1.markExited();
      alive.delete("owner-1");

      // Wall clock steps backward by 1 hour after exitedAt was persisted.
      nowMs -= 3_600_000;

      const challenger = new RuntimeLeaseManager({
        instanceId: "challenger-1",
        profileName: "default",
        processId: 3002,
        startedAt: nowMs,
        cwd: "/tmp/b",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });

      // First check triggers re-anchoring; subsequent immediate check does not storm.
      expect(challenger.shouldRetryAcquisition("background")).toBe(true);
      expect(challenger.acquire("background").acquired).toBe(false);
      expect(challenger.shouldRetryAcquisition("background")).toBe(false);

      // After RUNTIME_LEASE_DEAD_OWNER_GRACE_MS from the stepped-back clock, challenger reclaims.
      nowMs += RUNTIME_LEASE_DEAD_OWNER_GRACE_MS;
      expect(challenger.shouldRetryAcquisition("background")).toBe(true);
      expect(challenger.acquire("background").acquired).toBe(true);
    } finally {
      db.close();
    }
  });

  it("re-anchors an orphaned lease expiry on a backward wall-clock jump without retry storms", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new AppRuntimeInstanceStore(db);
      let nowMs = 1_700_000_000_000;
      const alive = new Set(["owner-1", "challenger-1"]);

      const owner1 = new RuntimeLeaseManager({
        instanceId: "owner-1",
        profileName: "default",
        processId: 4001,
        startedAt: nowMs,
        cwd: "/tmp/a",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });
      expect(owner1.acquire("messaging").acquired).toBe(true);

      // Orphan the active lease by removing its owner row from app_runtime_instances.
      db.raw.prepare("DELETE FROM app_runtime_instances WHERE instance_id = ?").run("owner-1");

      const challenger = new RuntimeLeaseManager({
        instanceId: "challenger-1",
        profileName: "default",
        processId: 4002,
        startedAt: nowMs,
        cwd: "/tmp/b",
        now: () => nowMs,
        store,
        runtimeIdentityIsAlive: (owner) => alive.has(owner.instanceId),
        systemBootedAt: nowMs - 60_000,
      });

      // First acquisition anchors the orphan lease's finite expiresAt = nowMs + 60s.
      expect(challenger.shouldRetryAcquisition("messaging")).toBe(true);
      expect(challenger.acquire("messaging").acquired).toBe(false);
      expect(challenger.shouldRetryAcquisition("messaging")).toBe(false);

      // Wall clock steps backward by 1 hour while the orphan lease has a finite expiresAt.
      nowMs -= 3_600_000;

      // shouldRetryAcquisition triggers one re-anchoring acquire(), then stops retrying until grace elapses.
      expect(challenger.shouldRetryAcquisition("messaging")).toBe(true);
      expect(challenger.acquire("messaging").acquired).toBe(false);
      expect(challenger.shouldRetryAcquisition("messaging")).toBe(false);

      // After RUNTIME_LEASE_DEAD_OWNER_GRACE_MS from the stepped-back clock, challenger reclaims.
      nowMs += RUNTIME_LEASE_DEAD_OWNER_GRACE_MS;
      expect(challenger.shouldRetryAcquisition("messaging")).toBe(true);
      expect(challenger.acquire("messaging").acquired).toBe(true);
    } finally {
      db.close();
    }
  });
});
