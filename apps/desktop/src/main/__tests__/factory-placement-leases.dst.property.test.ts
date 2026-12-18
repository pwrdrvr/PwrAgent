import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import {
  acquireFactoryExecutionLease,
  canMutateFactoryLease,
  FactoryLeaseHeartbeatTracker,
  reclaimStaleFactoryLeases,
  reconcileLeasesOnRefineryHandoff,
  type FactoryLeaseRealityCheck,
} from "@pwragent/owner-core/factory-leases";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryExecutionLease,
} from "@pwragent/shared/factory-delivery-loop";
import { mergeHydratedDeliveryLoopIssues } from "../factory/factory-delivery-loop-github";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createFactoryDeliveryLoopOwnerWiring } from "../factory/factory-delivery-loop-wiring";
import {
  createFactoryFederationPlacementService,
  type FactoryPlacementPeerInfo,
} from "../factory/factory-federation-placement";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  type SimulatedClock,
} from "./helpers/dst-kit";

const PROJECT_KEY = "directory:/repos/pwragent";
const REPO_KEY = "github.com/pwrdrvr/pwragent";

let activeClock: SimulatedClock | undefined;

afterEach(() => {
  activeClock?.restore();
  activeClock = undefined;
});

function createMemoryStore(): FactoryDeliveryLoopStore {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issuesByProject = new Map<string, Map<string, FactoryDeliveryLoopIssueInput>>();
  return {
    readConfig: (projectKey) => configs.get(projectKey),
    saveConfig: (config) => {
      const prev = configs.get(config.projectKey);
      const changed = JSON.stringify(prev) !== JSON.stringify(config);
      if (changed) configs.set(config.projectKey, structuredClone(config));
      return changed;
    },
    updateConfig: (projectKey, updater) => {
      const prev = configs.get(projectKey);
      const next = updater(prev ? structuredClone(prev) : undefined);
      const changed = JSON.stringify(prev) !== JSON.stringify(next);
      if (changed) configs.set(projectKey, structuredClone(next));
      return { config: structuredClone(next), changed };
    },
    listEnrolledConfigs: () => [...configs.values()].filter((c) => c.enrolled).map((c) => structuredClone(c)),
    listIssues: (projectKey) => [...(issuesByProject.get(projectKey)?.values() ?? [])].map((i) => structuredClone(i)),
    saveIssuesBatch: (projectKey, batch) => {
      let map = issuesByProject.get(projectKey);
      if (!map) {
        map = new Map();
        issuesByProject.set(projectKey, map);
      }
      let written = 0;
      for (const issue of batch) {
        const prev = map.get(issue.id);
        if (JSON.stringify(prev) !== JSON.stringify(issue)) {
          map.set(issue.id, structuredClone(issue));
          written += 1;
        }
      }
      return written;
    },
    pruneIssuesNotIn: (projectKey, keepIds) => {
      const keep = new Set(keepIds);
      const map = issuesByProject.get(projectKey);
      if (!map) return 0;
      let removed = 0;
      for (const id of map.keys()) {
        if (!keep.has(id)) {
          map.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
  };
}

function makeIssue(
  overrides: Partial<FactoryDeliveryLoopIssueInput> & { id: string; key: string },
): FactoryDeliveryLoopIssueInput {
  return {
    title: `Deliver ${overrides.key}`,
    state: "todo",
    labels: [],
    updatedAt: 1_700_000_000_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

type LeaseStep =
  | { kind: "advance"; ms: number }
  | { kind: "jump_back"; ms: number }
  | { kind: "heartbeat"; staleGenOffset: number }
  | { kind: "reclaim"; dryRun: boolean; reality: "thread_active" | "pr_opened" | "abandoned" | "uncertain" }
  | { kind: "acquire"; hostId: string };

const arbLeaseStep: fc.Arbitrary<LeaseStep> = fc.oneof(
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 10_000, max: 900_000 }) }),
  fc.record({ kind: fc.constant("jump_back" as const), ms: fc.integer({ min: 1_000, max: 120_000 }) }),
  fc.record({ kind: fc.constant("heartbeat" as const), staleGenOffset: fc.constantFrom(0, -1) }),
  fc.record({
    kind: fc.constant("reclaim" as const),
    dryRun: fc.boolean(),
    reality: fc.constantFrom("thread_active", "pr_opened", "abandoned", "uncertain"),
  }),
  fc.record({
    kind: fc.constant("acquire" as const),
    hostId: fc.constantFrom("outpost-1", "peer-2", "local"),
  }),
);

describe("PWR-301 DST: leases, clock jumps, CAS generations, and Refinery handoff", () => {
  it("preserves monotonic CAS generations, survives clock jumps, and never steals healthy or uncertain leases under fc.scheduler interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(arbLeaseStep, { minLength: 4, maxLength: 16, size: "max" }),
        async (scheduler, steps) => {
          activeClock?.restore();
          const clock = createSimulatedClock(1_700_000_000_000);
          activeClock = clock;
          const tracker = new FactoryLeaseHeartbeatTracker();
          const ttlMs = 60_000;
          const graceMs = 30_000;

          let issue: FactoryDeliveryLoopIssueInput = makeIssue({ id: "iss-1", key: "PWR-301", state: "in_progress" });
          let maxGenObserved = 0;
          const releasedCpuIds: string[] = [];

          const initial = acquireFactoryExecutionLease({
            projectKey: PROJECT_KEY,
            issue,
            hostInstanceId: "outpost-1",
            hostLabel: "outpost-1",
            machineId: "hw-outpost-1",
            threadRef: "pwragent://thread/t-1?backend=codex&instanceId=outpost-1",
            role: "builder",
            category: "implement",
            refineryEpoch: 1,
            now: clock.now(),
            ttlMs,
            cpuCheckoutRequestId: "cpu-req-1",
            heartbeatTracker: tracker,
          });
          expect(initial.ok).toBe(true);
          if (initial.ok) {
            issue = { ...issue, executionLease: initial.lease, leaseGeneration: initial.leaseGeneration };
            maxGenObserved = initial.leaseGeneration;
          }

          for (const step of steps) {
            if (step.kind === "advance") {
              clock.advance(step.ms);
              continue;
            }
            if (step.kind === "jump_back") {
              const beforeLease = issue.executionLease;
              const beforeEffective = beforeLease
                ? tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, beforeLease)
                : undefined;
              clock.jump(-step.ms);
              if (beforeLease && beforeEffective !== undefined) {
                // Backward clock jump must NEVER shorten or falsely expire an active lease.
                expect(tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, beforeLease)).toBeGreaterThanOrEqual(
                  beforeEffective,
                );
              }
              continue;
            }
            if (step.kind === "heartbeat") {
              const lease = issue.executionLease;
              if (!lease) continue;
              const targetGen = lease.generation + step.staleGenOffset;
              const beforeExp = tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, lease);
              const res = tracker.recordHeartbeat({
                projectKey: PROJECT_KEY,
                issueId: issue.id,
                generation: targetGen,
                now: clock.now(),
                ttlMs,
              });
              if (targetGen < lease.generation) {
                expect(res).toBeUndefined();
                expect(tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, lease)).toBe(beforeExp);
              } else {
                expect(tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, lease)).toBeGreaterThanOrEqual(beforeExp);
              }
              continue;
            }
            if (step.kind === "acquire") {
              const prevGen = issue.leaseGeneration ?? 0;
              const res = acquireFactoryExecutionLease({
                projectKey: PROJECT_KEY,
                issue,
                hostInstanceId: step.hostId,
                hostLabel: step.hostId,
                threadRef: `pwragent://thread/t-${prevGen + 1}?backend=codex&instanceId=${step.hostId}`,
                role: "builder",
                category: "implement",
                refineryEpoch: 1,
                now: clock.now(),
                ttlMs,
                heartbeatTracker: tracker,
              });
              if (res.ok) {
                expect(res.leaseGeneration).toBeGreaterThan(maxGenObserved);
                maxGenObserved = res.leaseGeneration;
                issue = { ...issue, executionLease: res.lease, leaseGeneration: res.leaseGeneration };
              } else {
                // Active unexpired lease must prevent double acquisition.
                expect(issue.executionLease).toBeDefined();
                expect(tracker.effectiveExpiresAt(PROJECT_KEY, issue.id, issue.executionLease!)).toBeGreaterThan(
                  clock.now(),
                );
              }
              continue;
            }
            if (step.kind === "reclaim") {
              const beforeLease = issue.executionLease;
              const beforeReleasedCount = releasedCpuIds.length;
              let done = false;
              const realityCheck = scheduler.scheduleFunction(
                async (): Promise<FactoryLeaseRealityCheck> => {
                  switch (step.reality) {
                    case "thread_active":
                      return { kind: "thread_active" };
                    case "pr_opened":
                      return { kind: "pr_opened", prNumber: 77 };
                    case "abandoned":
                      return { kind: "abandoned", reason: "Peer crashed", clearOwningThread: true };
                    case "uncertain":
                      return { kind: "uncertain", reason: "Transient RPC timeout" };
                  }
                },
              );

              let reclaimedResult: Awaited<ReturnType<typeof reclaimStaleFactoryLeases>> | undefined;
              const runPromise = reclaimStaleFactoryLeases({
                projectKey: PROJECT_KEY,
                issues: [issue],
                now: clock.now(),
                ttlMs,
                graceMs,
                dryRun: step.dryRun,
                heartbeatTracker: tracker,
                checkOwnerAndForgeReality: async () => await realityCheck(),
                releaseCpuCheckout: async (lease) => {
                  if (lease.cpuCheckoutRequestId) releasedCpuIds.push(lease.cpuCheckoutRequestId);
                },
              }).then((r) => {
                reclaimedResult = r;
                done = true;
              });

              await drainSchedulerUntil(scheduler, () => done);
              await runPromise;

              const r = reclaimedResult!;
              if (step.dryRun) {
                // Dry run NEVER mutates issues and NEVER releases CPU checkouts.
                expect(r.mutatedIssues).toHaveLength(0);
                expect(releasedCpuIds.length).toBe(beforeReleasedCount);
                expect(r.issues[0]).toEqual(issue);
              } else {
                issue = r.issues[0]!;
                // Monotonic leaseGeneration never regresses!
                expect(issue.leaseGeneration ?? 0).toBeGreaterThanOrEqual(maxGenObserved);
                if (beforeLease && r.result.inspected > 0) {
                  if (step.reality === "thread_active" || step.reality === "uncertain") {
                    // Healthy active or uncertain leases are NEVER stolen!
                    expect(issue.executionLease?.generation).toBe(beforeLease.generation);
                  } else if (step.reality === "abandoned") {
                    expect(issue.executionLease).toBeUndefined();
                    expect(canMutateFactoryLease(issue.executionLease, beforeLease.generation)).toBe(false);
                  } else if (step.reality === "pr_opened") {
                    expect(issue.executionLease).toBeUndefined();
                  }
                }
              }
            }
          }
          clock.restore();
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("reconciles active remote leases on Singleton Refinery handoff (epoch bump) BEFORE admitting new work", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    activeClock = clock;
    const store = createMemoryStore();

    let refineryEpoch = 1;
    let refineryAuthorized = true;
    let remoteReality: FactoryLeaseRealityCheck = { kind: "uncertain", reason: "Peer still reconnecting after failover" };
    const dispatchCalls: string[] = [];

    const existingLease: FactoryExecutionLease = {
      generation: 1,
      hostInstanceId: "outpost-arm-01",
      hostLabel: "outpost-arm-01",
      machineId: "hw-outpost-1",
      ownerProjectKey: "directory:/srv/pwragent",
      isContainedOutpost: true,
      threadRef: "pwragent://thread/remote-t1?backend=codex&instanceId=outpost-arm-01",
      role: "builder",
      category: "implement",
      refineryEpoch: 1,
      acquiredAt: clock.now() - 15_000,
      lastHeartbeatAt: clock.now() - 5_000,
      leaseExpiresAt: clock.now() + 60_000,
    };

    store.saveIssuesBatch(PROJECT_KEY, [
      makeIssue({
        id: "iss-active",
        key: "PWR-10",
        state: "in_progress",
        owningThreadId: existingLease.threadRef,
        liveTask: {
          taskId: existingLease.threadRef,
          role: "builder",
          category: "implement",
          startedAt: existingLease.acquiredAt,
          lastUpdatedAt: existingLease.lastHeartbeatAt,
          status: "running",
          hostLabel: "outpost-arm-01",
          hostInstanceId: "outpost-arm-01",
          isContainedOutpost: true,
          leaseGeneration: 1,
          leaseExpiresAt: existingLease.leaseExpiresAt,
        },
        executionLease: existingLease,
        leaseGeneration: 1,
      }),
      makeIssue({
        id: "iss-new",
        key: "PWR-11",
        state: "todo",
      }),
    ]);

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      localInstanceId: "refinery-new",
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: refineryAuthorized,
        role: refineryAuthorized ? "primary" : "standby",
        mode: "auto",
        reason: refineryAuthorized ? "elected_auto" : "elected_remote",
        epoch: refineryEpoch,
        activeHostInstanceId: "refinery-new",
        detail: refineryAuthorized ? "Authorized primary" : "Standby host",
      }),
      checkLeaseReality: async () => remoteReality,
      ports: {
        dispatchTask: async ({ issue }) => {
          dispatchCalls.push(issue.key);
          return {
            placed: true,
            taskId: `local-${issue.key}`,
            hostInstanceId: "refinery-new",
            hostLabel: "refinery-new",
            refineryEpoch,
          };
        },
        transitionIssueState: async () => undefined,
      },
      now: () => clock.now(),
    });

    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });

    // 1. When NOT authorized as Singleton Refinery -> zero dispatches (fail closed).
    refineryAuthorized = false;
    const standbyTick = await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(standbyTick.tick.controls.ok).toBe(false);
    expect(dispatchCalls).toEqual([]);

    // 2. Promote to Refinery epoch 2 while remote lease reality is UNCERTAIN ->
    //    MUST hold admission fail-closed (no split-brain dispatch of PWR-11!).
    refineryAuthorized = true;
    refineryEpoch = 2;
    const uncertainHandoff = await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(uncertainHandoff.tick.controls.ok).toBe(false);
    expect(uncertainHandoff.tick.controls.errors.join(" ")).toContain("Refinery handoff");
    expect(dispatchCalls).toEqual([]);

    // 3. Remote peer confirms thread_active -> adopts PWR-10 lease to epoch 2
    //    (zero duplicate worktree for PWR-10) and admits PWR-11 cleanly!
    remoteReality = { kind: "thread_active" };
    const reconciledTick = await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(reconciledTick.tick.controls.ok).toBe(true);
    expect(dispatchCalls).toEqual(["PWR-11"]);
    const adoptedActive = store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-active");
    expect(adoptedActive?.executionLease?.refineryEpoch).toBe(2);
    expect(adoptedActive?.executionLease?.generation).toBe(1);
    const newlyPlaced = store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-new");
    expect(newlyPlaced?.executionLease?.refineryEpoch).toBe(2);
    expect(newlyPlaced?.executionLease?.generation).toBe(1);

    // Also confirm reconcileLeasesOnRefineryHandoff directly settles opened PRs.
    const prReconcile = await reconcileLeasesOnRefineryHandoff({
      projectKey: PROJECT_KEY,
      newRefineryEpoch: 3,
      issues: [adoptedActive!],
      now: clock.now(),
      checkOwnerAndForgeReality: async () => ({ kind: "pr_opened", prNumber: 55 }),
    });
    expect(prReconcile.readyForAdmission).toBe(true);
    expect(prReconcile.settledPrCount).toBe(1);
    expect(prReconcile.issues[0]?.executionLease).toBeUndefined();
  });

  it("enforces fail-closed Contained Outpost placement, peer ownerProjectKey routing, and CPU checkout reserve/release end-to-end", async () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    activeClock = clock;
    const store = createMemoryStore();

    let peers: FactoryPlacementPeerInfo[] = [];
    const cpuCalls: Array<{ action: string; resourceId: string; requestId: string }> = [];
    const remoteDispatches: Array<{ instanceId: string; ownerProjectKey: string; issueKey: string }> = [];
    const localDispatches: string[] = [];

    const placement = createFactoryFederationPlacementService({
      localIdentity: () => ({
        instanceId: "mac-local",
        instanceLabel: "Dev Mac",
        machineId: "hw-mac-1",
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        isAlwaysOn: false,
        isInteractive: true,
      }),
      resolveRepositoryKey: async () => REPO_KEY,
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: true,
        role: "primary",
        mode: "auto",
        reason: "elected_auto",
        epoch: 1,
        activeHostInstanceId: "mac-local",
        detail: "Primary",
      }),
      readDeliveryLoopConfig: (pk) => store.readConfig(pk),
      listPersistedIssues: (pk) => store.listIssues(pk),
      listPlacementPeers: () => peers,
      discoverPeerProject: async (instanceId) =>
        instanceId === "outpost-1"
          ? { ownerProjectKey: "directory:/srv/outpost/PwrAgnt" }
          : undefined,
      factoryCpu: {
        resource: (machineId) => `machine:${machineId}:cpu`,
        perform: async (request) => {
          cpuCalls.push(request);
          if (request.action === "reserve") {
            return {
              resourceId: request.resourceId,
              requestId: request.requestId,
              state: "granted",
              allocationId: `alloc-${request.requestId}`,
              generation: 1,
              deadlineAt: clock.now() + 60_000,
            };
          }
          // Finding #6: real ResourceCheckoutAuthority.factoryCpu() returns null for unknown status probes.
          if (request.action === "status") {
            return null;
          }
          return {
            resourceId: request.resourceId,
            requestId: request.requestId,
            state: "ended",
          };
        },
      },
      dispatchLocal: async ({ issue }) => {
        localDispatches.push(issue.key);
        return { threadId: `local-${issue.key}`, hostLabel: "Dev Mac" };
      },
      dispatchRemote: async ({ localProjectKey, instanceId, ownerProjectKey, issue, hostLabel }) => {
        remoteDispatches.push({ instanceId, ownerProjectKey, issueKey: issue.key });
        // Finding #9: dispatchRemote must receive localProjectKey for local preferredBackend lookup.
        expect(localProjectKey).toBe(PROJECT_KEY);
        return { threadId: `remote-${issue.key}`, hostLabel };
      },
      readLocalTaskStatus: async () => ({ taskId: "local", status: "running" }),
      readRemoteTaskStatus: async (_id, taskId) => ({ taskId, status: "running" }),
      interruptLocalThread: vi.fn(async () => undefined),
      interruptRemoteThread: vi.fn(async () => undefined),
      cleanupLocalWorktree: vi.fn(async () => undefined),
      cleanupRemoteWorktree: vi.fn(async () => undefined),
      now: () => clock.now(),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      githubClient: {
        fetchPullRequests: async () => [],
        armAutoMerge: async () => undefined,
        disarmAutoMerge: async () => undefined,
      },
      dispatchThread: placement.dispatchThread,
      interruptThread: placement.interruptThread,
      cleanupThreadWorktree: placement.cleanupThreadWorktree,
      readTaskStatus: placement.readTaskStatus,
      now: () => clock.now(),
    });

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      localInstanceId: "mac-local",
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: true,
        role: "primary",
        mode: "auto",
        reason: "elected_auto",
        epoch: 1,
        activeHostInstanceId: "mac-local",
        detail: "Primary",
      }),
      checkLeaseReality: placement.checkLeaseReality,
      releaseCpuCheckout: placement.releaseCpuCheckout,
      listPlacementHosts: placement.listPlacementHosts,
      ports: wiring.ports,
      now: () => clock.now(),
    });

    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    await runtime.command({
      action: "set_placement_policy",
      projectKey: PROJECT_KEY,
      placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
    });

    const extIssue = makeIssue({
      id: "iss-ext",
      key: "PWR-EXT",
      state: "todo",
      isExternalContributor: true,
    });
    store.saveIssuesBatch(PROJECT_KEY, [extIssue]);

    // 1. With NO Contained Outpost online, dispatch MUST fail closed and NEVER run on Dev Mac!
    const blockedTick = await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(localDispatches).toEqual([]);
    expect(remoteDispatches).toEqual([]);
    const blockedStored = store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-ext");
    expect(blockedStored?.placementBlockedReason).toBe("external_pr_requires_contained_outpost");
    expect(blockedStored?.executionLease).toBeUndefined();
    expect(blockedTick.tick.actions[0]?.placementBlockedReason).toBe("external_pr_requires_contained_outpost");
    // Finding #10: placement-blocked live dispatches must NOT inflate wipOccupancy.active.
    expect(blockedTick.tick.wipOccupancy?.active.total).toBe(0);

    // 2. Connect a verified Contained Outpost -> dispatches onto Outpost using peer's ownerProjectKey
    //    and reserves physical-machine CPU checkout!
    peers = [
      {
        instanceId: "outpost-1",
        label: "outpost-arm-01",
        status: "connected",
        capabilities: ["thread_navigation", "turn_control", "factory_federation_v2"],
        machineId: "hw-outpost-1",
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        isAlwaysOn: true,
        isInteractive: false,
        cpuCount: 4,
      },
    ];

    await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(localDispatches).toEqual([]);
    expect(remoteDispatches).toEqual([
      {
        instanceId: "outpost-1",
        ownerProjectKey: "directory:/srv/outpost/PwrAgnt",
        issueKey: "PWR-EXT",
      },
    ]);
    const placedStored = store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-ext");
    expect(placedStored?.placementBlockedReason).toBeUndefined();
    expect(placedStored?.executionLease?.hostInstanceId).toBe("outpost-1");
    expect(placedStored?.executionLease?.isContainedOutpost).toBe(true);
    expect(placedStored?.executionLease?.threadRef).toContain("instanceId=outpost-1");
    expect(placedStored?.executionLease?.cpuCheckoutRequestId).toBeDefined();
    expect(cpuCalls.some((c) => c.action === "reserve" && c.resourceId === "machine:hw-outpost-1:cpu")).toBe(true);

    // 3. Disconnect Outpost BEFORE lease expiry during Refinery handoff -> MUST hold fail-closed (Finding #2).
    peers = [];
    const preGraceHandoff = await reconcileLeasesOnRefineryHandoff({
      projectKey: PROJECT_KEY,
      newRefineryEpoch: 2,
      issues: store.listIssues(PROJECT_KEY),
      now: clock.now() + 60_000,
      checkOwnerAndForgeReality: (issue, lease) => placement.checkLeaseReality(PROJECT_KEY, issue, lease),
    });
    expect(preGraceHandoff.readyForAdmission).toBe(false);
    expect(preGraceHandoff.heldUncertainCount).toBe(1);
    expect(preGraceHandoff.reclaimedCount).toBe(0);
    expect(preGraceHandoff.issues.find((i) => i.id === "iss-ext")?.executionLease).toBeDefined();

    // 4. Advance past lease TTL + grace -> evaluateTick MUST NOT extend unverified stale lease (Finding #1)
    //    and MUST reclaim it automatically (and dry-run reclaim sees it too)!
    clock.advance(15 * 60_000);
    const dryReclaim = await runtime.command({ action: "reclaim_leases", projectKey: PROJECT_KEY, dryRun: true });
    expect(dryReclaim.lastReclaim?.reclaimedCount).toBe(1);
    expect(dryReclaim.lastReclaim?.dryRun).toBe(true);
    expect(store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-ext")?.executionLease).toBeDefined();

    // Automatic stale-lease reclaim inside evaluateTick() (without manual reclaim_leases call):
    const autoReclaimTick = await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(autoReclaimTick.tick.reclaimedLeases?.some((entry) => entry.disposition === "reclaimed")).toBe(true);
    expect(store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-ext")?.executionLease).toBeUndefined();
    expect(cpuCalls.some((c) => c.action === "release" && c.resourceId === "machine:hw-outpost-1:cpu")).toBe(true);
  });

  it("releases CPU checkout on hydrated completion, preserves config.toml pins, clamps stored stageWip, and allows relaxing profile placement (Findings #3, #5, #7)", async () => {
    const store = createMemoryStore();
    const clock = {
      t: 2_000_000,
      now() {
        return this.t;
      },
    };
    const releasedCheckouts: string[] = [];
    let taskDone = false;

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      localInstanceId: "mac-local",
      readRepoPolicy: async () => ({
        policy: {
          source: { path: ".pwragent/FACTORY.md", ref: "origin/main", commitOid: "a".repeat(40), found: false },
          autopilot: {
            mode: "semi_auto",
            dailySpendUsd: 50,
            maxConcurrentRuns: 3,
            maxConcurrentByState: {
              implement: 2,
              fix: 2,
              review: 2,
              preflight: 1,
              reservedReviewSlots: 1,
              maxTotalConcurrent: 3,
            },
          },
          // Merged profile placement (config.toml still has stricter outpost_contained + pin),
          // while repoPlacement is undefined (FACTORY.md did not enforce anything).
          placement: {
            executionTarget: "outpost_contained",
            pinnedInstanceId: "outpost-arm-01",
            pinnedHostLabel: "outpost-arm-01",
            requireOutpostForExternalPrs: true,
          },
          triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
          intake: { label: "factory", redMain: false },
          verify: { commands: [], uiPaths: [] },
          review: { maxRounds: 2, laterRounds: "new_diff", coverage: "exact_head" },
          seats: { byBand: { low: 1, medium: 1, high: 2 }, alwaysHuman: [], agentApprovalCounts: false },
        },
        warnings: [],
      }),
      syncProjectIssues: async ({ persistedIssues }) => {
        if (!taskDone) {
          return {
            issues: persistedIssues.map((item) => ({ ...item })),
            observedActiveTaskIds: persistedIssues
              .filter((item) => item.liveTask?.status === "running")
              .map((item) => item.liveTask!.taskId),
          };
        }
        // Run the real mergeHydratedDeliveryLoopIssues helper when a task transitions
        // from running -> completed to confirm hydration preserves executionLease for cleanup.
        const hydrated = mergeHydratedDeliveryLoopIssues({
          linearIssues: persistedIssues.map((item) => ({
            id: item.id,
            key: item.key,
            title: item.title,
            state: "done",
            stateName: "Done",
            labels: [...item.labels],
            updatedAt: clock.now(),
            blockedBy: [],
          })),
          linearFullSync: true,
          pullRequests: [],
          persistedIssues,
          taskStatuses: new Map([
            ["thr-hydrated", { taskId: "thr-hydrated", status: "completed", completedAt: clock.now() }],
          ]),
          now: clock.now(),
        });
        return { issues: hydrated };
      },
      releaseCpuCheckout: async (lease) => {
        if (lease.cpuCheckoutRequestId) releasedCheckouts.push(lease.cpuCheckoutRequestId);
      },
      ports: {
        dispatchTask: async () => ({ placed: true, taskId: "noop" }),
      },
      now: () => clock.now(),
    });

    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });

    // Finding #7: config.toml pinnedInstanceId must be preserved when stored.placement is unset.
    const initialSnap = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(initialSnap.config.placement?.pinnedInstanceId).toBe("outpost-arm-01");

    // Finding #7: stored stageWip must be clamped against profile ceilings.
    await runtime.command({
      action: "update_caps",
      projectKey: PROJECT_KEY,
      caps: { stageWip: { implement: 9, fix: 9, review: 9, preflight: 9, reservedReviewSlots: 5, maxTotalConcurrent: 12 } },
    });
    const clampedSnap = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(clampedSnap.config.caps.stageWip?.implement).toBeLessThanOrEqual(2);
    expect(clampedSnap.config.caps.stageWip?.maxTotalConcurrent).toBe(3);

    // Finding #5: relaxing profile placement from outpost_contained -> any must succeed
    // even if readRepoPolicy() still returns the stale merged config.toml placement!
    const relaxedSnap = await runtime.command({
      action: "set_placement_policy",
      projectKey: PROJECT_KEY,
      placement: { executionTarget: "any", requireOutpostForExternalPrs: false },
    });
    expect(relaxedSnap.config.placement?.executionTarget).toBe("any");
    expect(relaxedSnap.config.placement?.requireOutpostForExternalPrs).toBe(false);

    // Finding #3: hydrated task completion must release the CPU checkout and clear executionLease!
    const leasedIssue = makeIssue({
      id: "iss-hydrated",
      key: "PWR-303",
      state: "in_progress",
      liveTask: {
        taskId: "thr-hydrated",
        role: "builder",
        category: "implement",
        startedAt: clock.now() - 10_000,
        lastUpdatedAt: clock.now() - 1_000,
        status: "running",
      },
      executionLease: {
        generation: 1,
        hostInstanceId: "mac-local",
        threadRef: "thr-hydrated",
        role: "builder",
        category: "implement",
        refineryEpoch: 1,
        acquiredAt: clock.now() - 10_000,
        lastHeartbeatAt: clock.now() - 1_000,
        leaseExpiresAt: clock.now() + 60_000,
        cpuCheckoutRequestId: "cpu-req-hydrated-1",
      },
    });
    store.saveIssuesBatch(PROJECT_KEY, [leasedIssue]);

    taskDone = true;
    await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(releasedCheckouts).toEqual(["cpu-req-hydrated-1"]);
    expect(store.listIssues(PROJECT_KEY).find((i) => i.id === "iss-hydrated")?.executionLease).toBeUndefined();
  });

  it("bounds peer discovery/load probes to O(P), spreads same-tick multi-dispatches across hosts, and refuses over-subscribed capacity (Bugs C, E, F)", async () => {
    const store = createMemoryStore();
    const clock = { t: 3_000_000, now() { return this.t; } };
    let discoverCalls = 0;
    let loadProbeCalls = 0;
    const remoteDispatches: Array<{ instanceId: string; issueKey: string }> = [];

    const peers = Array.from({ length: 4 }, (_, idx) => ({
      instanceId: `outpost-${idx + 1}`,
      label: `outpost-${idx + 1}`,
      status: "connected" as const,
      capabilities: ["thread_navigation", "turn_control", "factory_federation_v2"] as const,
      machineId: `hw-outpost-${idx + 1}`,
      isOutpost: true,
      effectiveRole: "contained" as const,
      isContainedOutpost: true,
      isAlwaysOn: true,
      isInteractive: false,
      cpuCount: 2, // 1 slot per outpost (`floor(2 / 2) = 1`)
    }));

    const placement = createFactoryFederationPlacementService({
      localIdentity: () => ({
        instanceId: "mac-local",
        instanceLabel: "Dev Mac",
        machineId: "hw-mac",
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        isAlwaysOn: false,
        isInteractive: true,
      }),
      listPlacementPeers: () => peers.map((p) => ({ ...p, capabilities: [...p.capabilities] })),
      discoverPeerProject: async (instanceId) => {
        discoverCalls += 1;
        return { ownerProjectKey: `directory:/srv/${instanceId}/PwrAgnt` };
      },
      probePeerLoadStatus: async () => {
        loadProbeCalls += 1;
        return { cpuCount: 2, activeTurnCount: 0 };
      },
      resolveRepositoryKey: async () => REPO_KEY,
      readDeliveryLoopConfig: (pk) => store.readConfig(pk),
      listPersistedIssues: (pk) => store.listIssues(pk),
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: true,
        role: "primary",
        mode: "auto",
        reason: "elected_auto",
        epoch: 1,
        activeHostInstanceId: "mac-local",
        detail: "Primary",
      }),
      dispatchLocal: async () => ({ threadId: "local-should-not-run" }),
      dispatchRemote: async (input) => {
        remoteDispatches.push({ instanceId: input.instanceId, issueKey: input.issue.key });
        return {
          threadId: `pwragent://thread/t-${input.issue.id}?backend=codex&instanceId=${input.instanceId}`,
          hostLabel: input.hostLabel,
        };
      },
      readLocalTaskStatus: async () => undefined,
      readRemoteTaskStatus: async () => undefined,
      interruptLocalThread: async () => undefined,
      interruptRemoteThread: async () => undefined,
      cleanupLocalWorktree: async () => undefined,
      cleanupRemoteWorktree: async () => undefined,
      now: () => clock.now(),
    });

    const wiring = createFactoryDeliveryLoopOwnerWiring({
      githubClient: {
        fetchPullRequests: async () => [],
        armAutoMerge: async () => undefined,
        disarmAutoMerge: async () => undefined,
      },
      dispatchThread: placement.dispatchThread,
      interruptThread: placement.interruptThread,
      cleanupThreadWorktree: placement.cleanupThreadWorktree,
      readTaskStatus: placement.readTaskStatus,
      now: () => clock.now(),
    });

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      localInstanceId: "mac-local",
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: true,
        role: "primary",
        mode: "auto",
        reason: "elected_auto",
        epoch: 1,
        activeHostInstanceId: "mac-local",
        detail: "Primary",
      }),
      checkLeaseReality: placement.checkLeaseReality,
      ports: wiring.ports,
      now: () => clock.now(),
    });

    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    await runtime.command({
      action: "set_placement_policy",
      projectKey: PROJECT_KEY,
      placement: { executionTarget: "outpost_contained", requireOutpostForExternalPrs: true },
    });
    await runtime.command({
      action: "update_caps",
      projectKey: PROJECT_KEY,
      caps: {
        perTick: { implement: 6, fix: 2, reviewer: 2, preflight: 2, notifications: 4 },
        stageWip: { implement: 6, fix: 2, review: 2, preflight: 1, reservedReviewSlots: 0, maxTotalConcurrent: 6 },
      },
    });

    // 6 ready issues, but only 4 outposts with 1 slot each -> exactly 4 placed across 4 distinct outposts,
    // remaining 2 blocked fail-closed (no over-subscription, no piling onto outpost-1!),
    // AND peer discovery + load probes execute O(P)=4 times instead of O(K×P)=24!
    store.saveIssuesBatch(
      PROJECT_KEY,
      Array.from({ length: 6 }, (_, i) => makeIssue({ id: `iss-${i + 1}`, key: `PWR-${i + 1}`, state: "todo" })),
    );

    await runtime.evaluateTick({ projectKey: PROJECT_KEY });

    expect(remoteDispatches).toHaveLength(4);
    expect(new Set(remoteDispatches.map((d) => d.instanceId)).size).toBe(4);
    expect(discoverCalls).toBe(4);
    expect(loadProbeCalls).toBe(4);

    const persisted = store.listIssues(PROJECT_KEY);
    const blocked = persisted.filter((i) => i.placementBlockedReason === "no_contained_outpost_available");
    expect(blocked).toHaveLength(2);
  });

  it("releases stale-deadline CPU grants cleanly, enforces Refinery re-election reconciliation, and serializes live reclaim_leases (Bugs A, D, H, P, R)", async () => {
    const store = createMemoryStore();
    const clock = { t: 4_000_000, now() { return this.t; } };
    const cpuActions: Array<{ action: string; requestId: string }> = [];
    let reserveMode: "ended" | "stale_grant" = "ended";

    const placement = createFactoryFederationPlacementService({
      localIdentity: () => ({
        instanceId: "mac-local",
        instanceLabel: "Dev Mac",
        machineId: "hw-mac",
        isOutpost: false,
        effectiveRole: "full",
        isContainedOutpost: false,
        isAlwaysOn: false,
        isInteractive: true,
      }),
      listPlacementPeers: () => [{
        instanceId: "outpost-1",
        label: "outpost-1",
        status: "connected",
        capabilities: ["thread_navigation", "turn_control", "factory_federation_v2"],
        machineId: "hw-outpost-1",
        isOutpost: true,
        effectiveRole: "contained",
        isContainedOutpost: true,
        isAlwaysOn: true,
        isInteractive: false,
        cpuCount: 4,
      }],
      discoverPeerProject: async () => ({ ownerProjectKey: "directory:/srv/outpost/PwrAgnt" }),
      resolveRepositoryKey: async () => REPO_KEY,
      readDeliveryLoopConfig: (pk) => store.readConfig(pk),
      listPersistedIssues: (pk) => store.listIssues(pk),
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: true,
        role: "primary",
        mode: "auto",
        reason: "elected_auto",
        epoch: 1,
        activeHostInstanceId: "mac-local",
        detail: "Primary",
      }),
      factoryCpu: {
        resource: (machineId) => `machine:${machineId}:cpu`,
        perform: async (req) => {
          cpuActions.push({ action: req.action, requestId: req.requestId });
          if (req.action === "status") return null;
          if (req.action === "reserve") {
            return reserveMode === "ended"
              ? { state: "ended", requestId: req.requestId, resourceId: req.resourceId }
              : { state: "granted", requestId: req.requestId, resourceId: req.resourceId, allocationId: "alloc-stale", generation: 1, deadlineAt: clock.now() - 1 };
          }
          return { state: "ended", requestId: req.requestId, resourceId: req.resourceId };
        },
      },
      dispatchLocal: async () => ({ threadId: "unused" }),
      dispatchRemote: async () => ({ threadId: "unused" }),
      readLocalTaskStatus: async () => undefined,
      readRemoteTaskStatus: async () => undefined,
      interruptLocalThread: async () => undefined,
      interruptRemoteThread: async () => undefined,
      cleanupLocalWorktree: async () => undefined,
      cleanupRemoteWorktree: async () => undefined,
      now: () => clock.now(),
    });

    // Bug R: refused reserve preserves fail-closed external_pr_requires_contained_outpost reason
    const issue = makeIssue({ id: "iss-q", key: "PWR-Q", isExternalContributor: true });
    const plannedDispatch = {
      issueId: issue.id,
      issueKey: issue.key,
      state: "todo" as const,
      nextState: "in_progress" as const,
      action: "dispatch_implement" as const,
      label: "Dispatch implement",
      dryRunLabel: "Would dispatch implement",
      reason: "test",
      deferredByTickCap: false,
      disarmAutoMerge: false,
      nextAttempts: createEmptyDeliveryLoopAttempts(),
      quotedUntrustedComments: [],
      blockedByKeys: [],
    };
    store.saveConfig({
      ...defaultFactoryDeliveryLoopConfig(PROJECT_KEY),
      enrolled: true,
      mode: "live",
      placement: { executionTarget: "any", requireOutpostForExternalPrs: true },
    });
    const endedRes = await placement.dispatchThread({
      projectKey: PROJECT_KEY,
      projectDir: "/repos/PwrAgnt",
      workMode: "worktree",
      prompt: "test",
      issue,
      action: plannedDispatch,
    });
    expect(endedRes.placed).toBe(false);
    if (!endedRes.placed) {
      expect(endedRes.blockReason).toBe("external_pr_requires_contained_outpost");
    }

    // Bug D: stale-deadline grant releases immediately so it never leaks a CPU slot
    cpuActions.length = 0;
    reserveMode = "stale_grant";
    const staleRes = await placement.dispatchThread({
      projectKey: PROJECT_KEY,
      projectDir: "/repos/PwrAgnt",
      workMode: "worktree",
      prompt: "test",
      issue,
      action: plannedDispatch,
    });
    expect(staleRes.placed).toBe(false);
    const reservedStale = cpuActions.find((c) => c.action === "reserve");
    expect(reservedStale).toBeDefined();
    expect(cpuActions.some((c) => c.action === "release" && c.requestId === reservedStale!.requestId)).toBe(true);

    // Bug H & P: Refinery authority drop clears reconciled epoch; re-election at SAME epoch reconciles leases!
    // Also live reclaim_leases rejects when Refinery authority is not held.
    let refineryAuthorized = true;
    let realityChecks = 0;
    const runtimeStore = createMemoryStore();
    const runtime = createFactoryDeliveryLoopRuntime({
      store: runtimeStore,
      leaseHeld: () => true,
      localInstanceId: "mac-local",
      evaluateRefineryAuthority: async () => ({
        repositoryKey: REPO_KEY,
        authorized: refineryAuthorized,
        role: refineryAuthorized ? "primary" : "standby",
        mode: "auto",
        reason: refineryAuthorized ? "elected_auto" : "elected_remote",
        epoch: 1,
        activeHostInstanceId: refineryAuthorized ? "mac-local" : "other-host",
        detail: refineryAuthorized ? "Primary" : "Standby",
      }),
      checkLeaseReality: async () => {
        realityChecks += 1;
        return { kind: "thread_active" };
      },
      ports: { dispatchTask: async () => ({ placed: true, taskId: "t-new" }) },
      now: () => clock.now(),
    });
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    runtimeStore.saveIssuesBatch(PROJECT_KEY, [
      makeIssue({
        id: "iss-h",
        key: "PWR-H",
        state: "in_progress",
        executionLease: {
          generation: 1,
          hostInstanceId: "outpost-1",
          threadRef: "pwragent://thread/t-1?backend=codex&instanceId=outpost-1",
          role: "builder",
          category: "implement",
          refineryEpoch: 1,
          acquiredAt: clock.now() - 10_000,
          lastHeartbeatAt: clock.now() - 5_000,
          leaseExpiresAt: clock.now() + 60_000,
        },
      }),
    ]);

    // Tick 1 reconciles epoch 1 (1 check)
    await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(realityChecks).toBe(1);

    // Tick 2 at same epoch without losing authority skips handoff reconciliation (still 1 check)
    await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(realityChecks).toBe(1);

    // Lose authority -> live reclaim_leases rejects; tick blocks and clears reconciled epoch
    refineryAuthorized = false;
    await expect(
      runtime.command({ action: "reclaim_leases", projectKey: PROJECT_KEY, dryRun: false }),
    ).rejects.toThrow(/Singleton Refinery authority is required/);
    await runtime.evaluateTick({ projectKey: PROJECT_KEY });

    // Regain authority at SAME epoch 1 -> MUST re-reconcile active lease (realityChecks -> 2)!
    refineryAuthorized = true;
    await runtime.evaluateTick({ projectKey: PROJECT_KEY });
    expect(realityChecks).toBe(2);
  });
});
