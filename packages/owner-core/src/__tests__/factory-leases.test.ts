import { describe, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryExecutionLease,
} from "@pwragent/shared/factory-delivery-loop";
import {
  acquireFactoryExecutionLease,
  canMutateFactoryLease,
  DEFAULT_FACTORY_LEASE_GRACE_MS,
  DEFAULT_FACTORY_LEASE_TTL_MS,
  FactoryLeaseHeartbeatTracker,
  isFactoryLeasePastGrace,
  nextFactoryLeaseGeneration,
  reclaimStaleFactoryLeases,
  reconcileLeasesOnRefineryHandoff,
} from "../factory-leases";

const PROJECT = "directory:/repo/pwragent";

function makeIssue(
  overrides: Partial<FactoryDeliveryLoopIssueInput> & Pick<FactoryDeliveryLoopIssueInput, "id" | "key">,
): FactoryDeliveryLoopIssueInput {
  return {
    title: `Issue ${overrides.key}`,
    source: "linear",
    state: "in_progress",
    labels: ["factory"],
    updatedAt: 1_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

function makeLease(overrides?: Partial<FactoryExecutionLease>): FactoryExecutionLease {
  return {
    generation: 1,
    hostInstanceId: "outpost-1",
    hostLabel: "Outpost 1",
    machineId: "hw-1",
    ownerProjectKey: "directory:/srv/repo",
    isContainedOutpost: true,
    threadRef: "pwragent://thread/t-1?backend=codex&instanceId=outpost-1",
    worktreePath: "/srv/wt/1",
    role: "builder",
    category: "implement",
    refineryEpoch: 1,
    acquiredAt: 10_000,
    lastHeartbeatAt: 10_000,
    leaseExpiresAt: 10_000 + DEFAULT_FACTORY_LEASE_TTL_MS,
    cpuCheckoutRequestId: "cpu-1",
    ...overrides,
  };
}

describe("PWR-301 Factory lease state machine (mutation-hardened)", () => {
  it("tracks heartbeats monotonically in memory, ignores stale generations/clock jumps, and clears safely", () => {
    const tracker = new FactoryLeaseHeartbeatTracker();
    const first = tracker.recordHeartbeat({
      projectKey: PROJECT,
      issueId: "i-1",
      generation: 2,
      now: 100_000,
      ttlMs: 30_000,
    });
    expect(first).toEqual({ generation: 2, lastHeartbeatAt: 100_000, leaseExpiresAt: 130_000 });
    expect(tracker.get(PROJECT, "i-1", 1)).toBeUndefined();
    expect(tracker.get(PROJECT, "i-1", 2)).toEqual(first);

    // Stale generation is rejected
    expect(tracker.recordHeartbeat({ projectKey: PROJECT, issueId: "i-1", generation: 1, now: 200_000 })).toBeUndefined();

    // Backward clock jump never shrinks lastHeartbeatAt or leaseExpiresAt
    const backward = tracker.recordHeartbeat({
      projectKey: PROJECT,
      issueId: "i-1",
      generation: 2,
      now: 90_000,
      ttlMs: 10_000,
    });
    expect(backward).toEqual({ generation: 2, lastHeartbeatAt: 100_000, leaseExpiresAt: 130_000 });

    // Forward heartbeat extends expiry; ttlMs clamps to at least 1_000ms
    const extended = tracker.recordHeartbeat({
      projectKey: PROJECT,
      issueId: "i-1",
      generation: 2,
      now: 120_000,
      ttlMs: 50,
    });
    expect(extended).toEqual({ generation: 2, lastHeartbeatAt: 120_000, leaseExpiresAt: 130_000 });

    const lease = makeLease({ generation: 2, leaseExpiresAt: 110_000 });
    expect(tracker.effectiveExpiresAt(PROJECT, "i-1", lease)).toBe(130_000);
    expect(tracker.effectiveExpiresAt(PROJECT, "i-1", makeLease({ generation: 3, leaseExpiresAt: 115_000 }))).toBe(115_000);

    // Clear with wrong expectedGeneration does NOT delete
    tracker.clear(PROJECT, "i-1", 1);
    expect(tracker.get(PROJECT, "i-1", 2)).toBeDefined();
    // Clear with matching expectedGeneration deletes
    tracker.clear(PROJECT, "i-1", 2);
    expect(tracker.get(PROJECT, "i-1", 2)).toBeUndefined();

    // clearProject removes only matching project entries
    tracker.recordHeartbeat({ projectKey: PROJECT, issueId: "a", generation: 1, now: 10_000 });
    tracker.recordHeartbeat({ projectKey: "directory:/other", issueId: "a", generation: 1, now: 10_000 });
    tracker.clearProject(PROJECT);
    expect(tracker.get(PROJECT, "a", 1)).toBeUndefined();
    expect(tracker.get("directory:/other", "a", 1)).toBeDefined();
  });

  it("enforces monotonic lease generations, CAS guards, active-lease exclusion, and grace window boundaries", () => {
    const tracker = new FactoryLeaseHeartbeatTracker();
    const issue = makeIssue({ id: "i-1", key: "PWR-1", leaseGeneration: 4 });
    expect(nextFactoryLeaseGeneration(issue)).toBe(5);
    expect(canMutateFactoryLease(undefined, 1)).toBe(false);
    expect(canMutateFactoryLease(makeLease({ generation: 3 }), 2)).toBe(false);
    expect(canMutateFactoryLease(makeLease({ generation: 3 }), 3)).toBe(true);

    const first = acquireFactoryExecutionLease({
      projectKey: PROJECT,
      issue,
      hostInstanceId: "outpost-1",
      hostLabel: "Outpost 1",
      machineId: "hw-1",
      ownerProjectKey: "directory:/srv/repo",
      isContainedOutpost: true,
      threadRef: "thr-1",
      worktreePath: "/srv/wt/1",
      role: "builder",
      category: "implement",
      refineryEpoch: 2,
      now: 50_000,
      ttlMs: 10_000,
      cpuCheckoutRequestId: "cpu-req-1",
      heartbeatTracker: tracker,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.leaseGeneration).toBe(5);
    expect(first.lease.leaseExpiresAt).toBe(60_000);

    const leasedIssue = { ...issue, executionLease: first.lease, leaseGeneration: first.leaseGeneration };

    // Refuses acquiring while lease is still active (including via in-memory heartbeat)
    tracker.recordHeartbeat({ projectKey: PROJECT, issueId: "i-1", generation: 5, now: 62_000, ttlMs: 10_000 });
    const blocked = acquireFactoryExecutionLease({
      projectKey: PROJECT,
      issue: leasedIssue,
      hostInstanceId: "outpost-2",
      threadRef: "thr-2",
      role: "builder",
      category: "implement",
      refineryEpoch: 2,
      now: 65_000,
      heartbeatTracker: tracker,
    });
    expect(blocked.ok).toBe(false);

    // Explicit allowReplaceExisting bumps generation monotonically
    const replaced = acquireFactoryExecutionLease({
      projectKey: PROJECT,
      issue: leasedIssue,
      hostInstanceId: "outpost-2",
      threadRef: "thr-2",
      role: "builder",
      category: "implement",
      refineryEpoch: 3,
      now: 65_000,
      ttlMs: 10_000,
      heartbeatTracker: tracker,
      allowReplaceExisting: true,
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) expect(replaced.leaseGeneration).toBe(6);

    // Grace boundary: exactly at effectiveExpiresAt + graceMs is pastGrace; 1ms before is not
    const leaseForGrace = makeLease({ generation: 1, leaseExpiresAt: 100_000 });
    const beforeGrace = isFactoryLeasePastGrace({
      projectKey: PROJECT,
      issueId: "i-grace",
      lease: leaseForGrace,
      now: 100_000 + DEFAULT_FACTORY_LEASE_GRACE_MS - 1,
    });
    expect(beforeGrace.pastGrace).toBe(false);
    const atGrace = isFactoryLeasePastGrace({
      projectKey: PROJECT,
      issueId: "i-grace",
      lease: leaseForGrace,
      now: 100_000 + DEFAULT_FACTORY_LEASE_GRACE_MS,
    });
    expect(atGrace.pastGrace).toBe(true);
    expect(atGrace.expiredMs).toBe(DEFAULT_FACTORY_LEASE_GRACE_MS);
  });

  it("handles every reclaimStaleFactoryLeases disposition, dry-run zero-mutation, maxReclaim cap, and thrown probes", async () => {
    const tracker = new FactoryLeaseHeartbeatTracker();
    const expiredAt = 10_000;
    const now = expiredAt + DEFAULT_FACTORY_LEASE_GRACE_MS + 5_000;

    const issues: FactoryDeliveryLoopIssueInput[] = [
      // 1. Not expired -> skipped
      makeIssue({
        id: "fresh",
        key: "PWR-FRESH",
        executionLease: makeLease({ generation: 1, leaseExpiresAt: now + 60_000 }),
      }),
      // 2. Already has open PR on implement lease -> settled_pr_opened without oracle call
      makeIssue({
        id: "open-pr",
        key: "PWR-PR",
        executionLease: makeLease({ generation: 2, leaseExpiresAt: expiredAt, category: "implement", cpuCheckoutRequestId: "cpu-pr" }),
        pr: {
          number: 77,
          url: "https://github.com/o/r/pull/77",
          title: "Done",
          state: "open",
          headBranch: "feat/77",
          headOid: "abc",
          mergeableState: "clean",
          autoMergeArmed: false,
          checks: [],
          reviews: [],
          reviewThreads: [],
        },
      }),
      // 3. Oracle returns thread_active -> extended in memory
      makeIssue({
        id: "active",
        key: "PWR-ACT",
        executionLease: makeLease({ generation: 3, leaseExpiresAt: expiredAt }),
      }),
      // 4. Oracle returns pr_opened -> settled_pr_opened
      makeIssue({
        id: "oracle-pr",
        key: "PWR-OPR",
        executionLease: makeLease({ generation: 4, leaseExpiresAt: expiredAt, cpuCheckoutRequestId: "cpu-opr" }),
      }),
      // 5. Oracle returns thread_completed -> skipped_completed
      makeIssue({
        id: "done",
        key: "PWR-DONE",
        executionLease: makeLease({ generation: 5, leaseExpiresAt: expiredAt }),
      }),
      // 6. Oracle throws -> held_uncertain (fail-closed)
      makeIssue({
        id: "throws",
        key: "PWR-ERR",
        executionLease: makeLease({ generation: 6, leaseExpiresAt: expiredAt }),
      }),
      // 7. Oracle returns abandoned (without liveTask, clearOwningThread=true) -> reclaimed
      makeIssue({
        id: "abandoned",
        key: "PWR-AB",
        owningThreadId: "thr-old",
        owningWorktreePath: "/wt/old",
        executionLease: makeLease({ generation: 7, leaseExpiresAt: expiredAt, cpuCheckoutRequestId: "cpu-ab" }),
      }),
      // 8. Oracle returns abandoned (with liveTask, clearOwningThread=false) -> preserves owningThreadId
      makeIssue({
        id: "abandoned-keep",
        key: "PWR-ABK",
        owningThreadId: "thr-keep",
        liveTask: {
          taskId: "thr-keep",
          role: "builder",
          category: "implement",
          startedAt: 1_000,
          lastUpdatedAt: 2_000,
          status: "running",
        },
        executionLease: makeLease({ generation: 8, leaseExpiresAt: expiredAt }),
      }),
    ];

    const oracle = async (issue: FactoryDeliveryLoopIssueInput) => {
      switch (issue.id) {
        case "active":
          return { kind: "thread_active" as const };
        case "oracle-pr":
          return { kind: "pr_opened" as const, prNumber: 88 };
        case "done":
          return { kind: "thread_completed" as const };
        case "throws":
          throw new Error("peer rpc timeout");
        case "abandoned":
          return { kind: "abandoned" as const, reason: "thread missing", clearOwningThread: true };
        case "abandoned-keep":
          return { kind: "abandoned" as const, reason: "host offline", clearOwningThread: false };
        default:
          return { kind: "uncertain" as const, reason: "unexpected" };
      }
    };

    // Dry-run mutates nothing and releases zero CPU checkouts
    const dryReleased: string[] = [];
    const dry = await reclaimStaleFactoryLeases({
      projectKey: PROJECT,
      issues,
      now,
      dryRun: true,
      heartbeatTracker: tracker,
      checkOwnerAndForgeReality: oracle,
      releaseCpuCheckout: async (lease) => {
        if (lease.cpuCheckoutRequestId) dryReleased.push(lease.cpuCheckoutRequestId);
      },
    });
    expect(dry.mutatedIssues).toEqual([]);
    expect(dryReleased).toEqual([]);
    expect(dry.result.dryRun).toBe(true);
    expect(dry.result.inspected).toBe(7);
    expect(dry.result.settledPrCount).toBe(2);
    expect(dry.result.extendedCount).toBe(1);
    expect(dry.result.uncertainCount).toBe(1);
    expect(dry.result.reclaimedCount).toBe(2);
    expect(dry.result.entries.filter((e) => e.disposition === "would_reclaim")).toHaveLength(2);
    expect(tracker.get(PROJECT, "active", 3)).toBeUndefined();

    // maxReclaim caps inspected count
    const capped = await reclaimStaleFactoryLeases({
      projectKey: PROJECT,
      issues,
      now,
      dryRun: true,
      maxReclaim: 2,
      checkOwnerAndForgeReality: oracle,
    });
    expect(capped.result.inspected).toBe(2);

    // Live run executes mutations, extends active heartbeat in memory, and releases CPU checkouts
    const liveReleased: string[] = [];
    const live = await reclaimStaleFactoryLeases({
      projectKey: PROJECT,
      issues,
      now,
      dryRun: false,
      heartbeatTracker: tracker,
      checkOwnerAndForgeReality: oracle,
      releaseCpuCheckout: async (lease) => {
        if (lease.cpuCheckoutRequestId) liveReleased.push(lease.cpuCheckoutRequestId);
      },
    });
    expect(live.result.dryRun).toBe(false);
    expect(live.mutatedIssues.map((m) => m.id)).toEqual(["open-pr", "oracle-pr", "abandoned", "abandoned-keep"]);
    expect(liveReleased).toEqual(["cpu-pr", "cpu-opr", "cpu-ab", "cpu-1"]);
    expect(tracker.get(PROJECT, "active", 3)?.leaseExpiresAt).toBe(now + DEFAULT_FACTORY_LEASE_TTL_MS);

    const reclaimedAb = live.issues.find((i) => i.id === "abandoned")!;
    expect(reclaimedAb.executionLease).toBeUndefined();
    expect(reclaimedAb.owningThreadId).toBeUndefined();
    expect(reclaimedAb.owningWorktreePath).toBeUndefined();
    expect(reclaimedAb.leaseGeneration).toBe(7);
    expect(reclaimedAb.lastCompletedTask?.status).toBe("cancelled");

    const reclaimedKeep = live.issues.find((i) => i.id === "abandoned-keep")!;
    expect(reclaimedKeep.executionLease).toBeUndefined();
    expect(reclaimedKeep.owningThreadId).toBe("thr-keep");
    expect(reclaimedKeep.lastCompletedTask?.status).toBe("cancelled");
  });

  it("reconciles all Refinery handoff branches (adopt epoch bump, pr_opened, completed, abandoned pre/post grace, uncertain)", async () => {
    const tracker = new FactoryLeaseHeartbeatTracker();
    const now = 500_000;
    const released: string[] = [];

    const issues: FactoryDeliveryLoopIssueInput[] = [
      makeIssue({
        id: "active-old-epoch",
        key: "PWR-1",
        executionLease: makeLease({ generation: 1, refineryEpoch: 1, leaseExpiresAt: now + 60_000 }),
      }),
      makeIssue({
        id: "pr-opened",
        key: "PWR-2",
        executionLease: makeLease({ generation: 2, refineryEpoch: 1, cpuCheckoutRequestId: "cpu-2" }),
      }),
      makeIssue({
        id: "completed-no-live",
        key: "PWR-3",
        executionLease: makeLease({ generation: 3, refineryEpoch: 1, cpuCheckoutRequestId: "cpu-3" }),
      }),
      makeIssue({
        id: "abandoned-pre-grace",
        key: "PWR-4",
        executionLease: makeLease({ generation: 4, refineryEpoch: 1, leaseExpiresAt: now + 60_000 }),
      }),
      makeIssue({
        id: "abandoned-missing-thread",
        key: "PWR-5",
        owningThreadId: "thr-gone",
        executionLease: makeLease({ generation: 5, refineryEpoch: 1, leaseExpiresAt: now + 60_000, cpuCheckoutRequestId: "cpu-5" }),
      }),
      makeIssue({
        id: "probe-error",
        key: "PWR-6",
        executionLease: makeLease({ generation: 6, refineryEpoch: 1, leaseExpiresAt: now + 60_000 }),
      }),
    ];

    const res = await reconcileLeasesOnRefineryHandoff({
      projectKey: PROJECT,
      newRefineryEpoch: 3,
      issues,
      now,
      heartbeatTracker: tracker,
      releaseCpuCheckout: async (lease) => {
        if (lease.cpuCheckoutRequestId) released.push(lease.cpuCheckoutRequestId);
      },
      checkOwnerAndForgeReality: async (issue) => {
        switch (issue.id) {
          case "active-old-epoch":
            return { kind: "thread_active" };
          case "pr-opened":
            return { kind: "pr_opened", prNumber: 91 };
          case "completed-no-live":
            return { kind: "thread_completed" };
          case "abandoned-pre-grace":
            return { kind: "abandoned", reason: "peer disconnected", clearOwningThread: false };
          case "abandoned-missing-thread":
            return { kind: "abandoned", reason: "thread deleted", clearOwningThread: true };
          default:
            throw new Error("network partition");
        }
      },
    });

    expect(res.adoptedActiveCount).toBe(1);
    expect(res.settledPrCount).toBe(1);
    expect(res.reclaimedCount).toBe(1);
    // Pre-grace disconnected peer + probe error both hold fail-closed
    expect(res.heldUncertainCount).toBe(2);
    expect(res.readyForAdmission).toBe(false);
    expect(released).toEqual(["cpu-2", "cpu-3", "cpu-5"]);

    const adopted = res.issues.find((i) => i.id === "active-old-epoch")!;
    expect(adopted.executionLease?.refineryEpoch).toBe(3);
    expect(tracker.get(PROJECT, "active-old-epoch", 1)).toBeDefined();

    const preGrace = res.issues.find((i) => i.id === "abandoned-pre-grace")!;
    expect(preGrace.executionLease).toBeDefined();

    const deleted = res.issues.find((i) => i.id === "abandoned-missing-thread")!;
    expect(deleted.executionLease).toBeUndefined();
    expect(deleted.owningThreadId).toBeUndefined();
  });
});
