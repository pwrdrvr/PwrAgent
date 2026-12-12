import type { FactoryLeaseRealityCheck } from "@pwragent/owner-core/factory-leases";
import {
  selectFactoryPlacementHost,
  type FactoryPlacementCandidateHost,
} from "@pwragent/owner-core/factory-placement";
import type { FactoryRefineryAuthorityDecision } from "@pwragent/shared/factory-refinery";
import type {
  FactoryCpuRequest,
  FactoryCpuStatus,
} from "@pwragent/owner-core/resource-checkout-authority";
import type {
  FederationConnectionState,
  FederationPeerRole,
} from "@pwragent/shared/contracts/federation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryExecutionLease,
  FactoryPlacementBlockReason,
  FactoryPlacementHostSummary,
} from "@pwragent/shared/factory-delivery-loop";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import type { ObservedDeliveryLoopTaskStatus } from "./factory-delivery-loop-github";
import { isMissingOrArchivedThreadError } from "./factory-delivery-loop-wiring";

export interface FactoryPlacementPeerInfo {
  instanceId: string;
  label: string;
  status: FederationConnectionState;
  capabilities: readonly string[];
  machineId?: string;
  isOutpost: boolean;
  effectiveRole: FederationPeerRole;
  isContainedOutpost: boolean;
  isAlwaysOn: boolean;
  isInteractive: boolean;
  cpuCount?: number;
}

export interface FactoryPlacementLocalIdentity {
  instanceId: string;
  instanceLabel: string;
  machineId?: string;
  isOutpost: boolean;
  effectiveRole: FederationPeerRole;
  isContainedOutpost: boolean;
  isAlwaysOn: boolean;
  isInteractive: boolean;
  availableBackends?: readonly string[];
}

export interface FactoryFederationPlacementDeps {
  localIdentity: () => FactoryPlacementLocalIdentity;
  resolveRepositoryKey: (projectKey: string) => Promise<string | undefined>;
  evaluateRefineryAuthority: (projectKey: string) => Promise<FactoryRefineryAuthorityDecision>;
  readDeliveryLoopConfig: (projectKey: string) => FactoryDeliveryLoopConfig | undefined;
  listPersistedIssues: (projectKey: string) => readonly FactoryDeliveryLoopIssueInput[];
  listPlacementPeers: () => readonly FactoryPlacementPeerInfo[];
  discoverPeerProject: (
    instanceId: string,
    repositoryKey: string,
  ) => Promise<{ ownerProjectKey: string; availableBackends?: readonly string[] } | undefined>;
  probePeerLoadStatus?: (
    instanceId: string,
  ) => Promise<{ loadAvg1m?: number; cpuCount?: number; activeTurnCount?: number } | undefined>;
  factoryCpu?: {
    resource: (machineId: string) => string | undefined;
    perform: (request: FactoryCpuRequest) => Promise<FactoryCpuStatus | null>;
  };
  dispatchLocal: (input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    existingThreadId?: string;
    existingWorktreePath?: string;
  }) => Promise<{
    threadId: string;
    worktreePath?: string;
    hostLabel?: string;
    reusedOwningThread?: boolean;
  }>;
  dispatchRemote: (input: {
    localProjectKey: string;
    instanceId: string;
    hostLabel: string;
    ownerProjectKey: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    existingThreadId?: string;
    existingWorktreePath?: string;
  }) => Promise<{
    threadId: string;
    worktreePath?: string;
    hostLabel?: string;
    reusedOwningThread?: boolean;
  }>;
  readLocalTaskStatus: (
    taskId: string,
    options?: { previousAssistantMessageId?: string },
  ) => Promise<ObservedDeliveryLoopTaskStatus | undefined>;
  readRemoteTaskStatus: (
    instanceId: string,
    taskId: string,
    options?: { previousAssistantMessageId?: string },
  ) => Promise<ObservedDeliveryLoopTaskStatus | undefined>;
  interruptLocalThread: (input: { projectKey: string; threadId: string; reason: string }) => Promise<void>;
  interruptRemoteThread: (input: { instanceId: string; threadId: string; reason: string }) => Promise<void>;
  cleanupLocalWorktree: (input: {
    projectKey: string;
    threadId: string;
    worktreePath?: string;
    reason: string;
  }) => Promise<void>;
  cleanupRemoteWorktree: (input: {
    instanceId: string;
    threadId: string;
    worktreePath?: string;
    reason: string;
  }) => Promise<void>;
  now?: () => number;
}

export interface FactoryFederationPlacementService {
  listPlacementHosts: (projectKey: string) => Promise<FactoryPlacementHostSummary[]>;
  discoverCandidates: (input: {
    projectKey: string;
    repositoryKey: string;
    existingOwningInstanceId?: string;
  }) => Promise<FactoryPlacementCandidateHost[]>;
  dispatchThread: (input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    policy?: FactoryPolicy;
    existingThreadId?: string;
    existingWorktreePath?: string;
  }) => Promise<{
    placed?: boolean;
    blockReason?: FactoryPlacementBlockReason;
    blockDetail?: string;
    threadId?: string;
    worktreePath?: string;
    hostLabel?: string;
    hostInstanceId?: string;
    machineId?: string;
    ownerProjectKey?: string;
    isContainedOutpost?: boolean;
    cpuCheckoutRequestId?: string;
    refineryEpoch?: number;
    reusedOwningThread?: boolean;
  }>;
  readTaskStatus: (
    taskId: string,
    options?: { previousAssistantMessageId?: string },
  ) => Promise<ObservedDeliveryLoopTaskStatus | undefined>;
  interruptThread: (input: { projectKey: string; threadId: string; reason: string }) => Promise<void>;
  cleanupThreadWorktree: (input: {
    projectKey: string;
    threadId: string;
    worktreePath?: string;
    reason: string;
  }) => Promise<void>;
  checkLeaseReality: (
    projectKey: string,
    issue: FactoryDeliveryLoopIssueInput,
    lease: FactoryExecutionLease,
  ) => Promise<FactoryLeaseRealityCheck>;
  releaseCpuCheckout: (lease: FactoryExecutionLease) => Promise<void>;
}

const PEER_DISCOVERY_CACHE_TTL_MS = 15_000;
const PEER_LOAD_CACHE_TTL_MS = 5_000;
const PENDING_LEASE_TTL_MS = 60_000;
const MAX_PEER_PROJECT_CACHE_ENTRIES = 512;
const MAX_PEER_LOAD_CACHE_ENTRIES = 256;
const MAX_PENDING_DISPATCHED_LEASES = 512;

function setBoundedCacheEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

export function createFactoryFederationPlacementService(
  deps: FactoryFederationPlacementDeps,
): FactoryFederationPlacementService {
  const now = deps.now ?? Date.now;
  const peerProjectCache = new Map<
    string,
    { fetchedAt: number; project?: { ownerProjectKey: string; availableBackends?: readonly string[] } }
  >();
  const inFlightPeerProjects = new Map<
    string,
    Promise<{ ownerProjectKey: string; availableBackends?: readonly string[] } | undefined>
  >();
  const peerLoadCache = new Map<
    string,
    { fetchedAt: number; load?: { cpuCount?: number; activeTurnCount?: number } }
  >();
  const inFlightPeerLoads = new Map<
    string,
    Promise<{ cpuCount?: number; activeTurnCount?: number } | undefined>
  >();
  /**
   * Tracks leases dispatched earlier in the same tick (before `saveIssuesBatch` commits)
   * so sequential multi-dispatch ticks spread across hosts instead of piling onto one host.
   */
  const pendingDispatchedLeases = new Map<
    string,
    { projectKey: string; issueId: string; hostInstanceId: string; machineId?: string; dispatchedAt: number }
  >();
  let cpuReqSeq = 0;

  function activeLeaseCounts(
    projectKey: string,
    issues: readonly FactoryDeliveryLoopIssueInput[],
  ): {
    byInstance: Map<string, number>;
    byMachine: Map<string, number>;
  } {
    const byInstance = new Map<string, number>();
    const byMachine = new Map<string, number>();
    const persistedLeasedIssueIds = new Set<string>();
    const currentNow = now();
    for (const issue of issues) {
      const lease = issue.executionLease;
      if (!lease) continue;
      persistedLeasedIssueIds.add(issue.id);
      byInstance.set(lease.hostInstanceId, (byInstance.get(lease.hostInstanceId) ?? 0) + 1);
      if (lease.machineId) {
        byMachine.set(lease.machineId, (byMachine.get(lease.machineId) ?? 0) + 1);
      }
    }
    for (const [key, pending] of pendingDispatchedLeases) {
      if (currentNow - pending.dispatchedAt >= PENDING_LEASE_TTL_MS) {
        pendingDispatchedLeases.delete(key);
        continue;
      }
      if (pending.projectKey !== projectKey) continue;
      if (persistedLeasedIssueIds.has(pending.issueId)) {
        pendingDispatchedLeases.delete(key);
        continue;
      }
      byInstance.set(pending.hostInstanceId, (byInstance.get(pending.hostInstanceId) ?? 0) + 1);
      if (pending.machineId) {
        byMachine.set(pending.machineId, (byMachine.get(pending.machineId) ?? 0) + 1);
      }
    }
    return { byInstance, byMachine };
  }

  async function resolvePeerProjectCached(
    instanceId: string,
    repositoryKey: string,
  ): Promise<{ ownerProjectKey: string; availableBackends?: readonly string[] } | undefined> {
    const cacheKey = `${instanceId}\0${repositoryKey}`;
    const cached = peerProjectCache.get(cacheKey);
    const currentNow = now();
    if (cached && currentNow - cached.fetchedAt < PEER_DISCOVERY_CACHE_TTL_MS) {
      return cached.project;
    }
    const existingInFlight = inFlightPeerProjects.get(cacheKey);
    if (existingInFlight) {
      return await existingInFlight;
    }
    const fetchPromise = (async () => {
      try {
        const project = await deps.discoverPeerProject(instanceId, repositoryKey);
        setBoundedCacheEntry(
          peerProjectCache,
          cacheKey,
          { fetchedAt: now(), project },
          MAX_PEER_PROJECT_CACHE_ENTRIES,
        );
        return project;
      } catch {
        return undefined;
      } finally {
        inFlightPeerProjects.delete(cacheKey);
      }
    })();
    inFlightPeerProjects.set(cacheKey, fetchPromise);
    return await fetchPromise;
  }

  async function probePeerLoadCached(
    instanceId: string,
  ): Promise<{ cpuCount?: number; activeTurnCount?: number } | undefined> {
    if (!deps.probePeerLoadStatus) return undefined;
    const cached = peerLoadCache.get(instanceId);
    const currentNow = now();
    if (cached && currentNow - cached.fetchedAt < PEER_LOAD_CACHE_TTL_MS) {
      return cached.load;
    }
    const existingInFlight = inFlightPeerLoads.get(instanceId);
    if (existingInFlight) {
      return await existingInFlight;
    }
    const probePromise = (async () => {
      try {
        const load = await deps.probePeerLoadStatus!(instanceId);
        setBoundedCacheEntry(
          peerLoadCache,
          instanceId,
          { fetchedAt: now(), load },
          MAX_PEER_LOAD_CACHE_ENTRIES,
        );
        return load;
      } catch {
        return undefined;
      } finally {
        inFlightPeerLoads.delete(instanceId);
      }
    })();
    inFlightPeerLoads.set(instanceId, probePromise);
    return await probePromise;
  }

  async function probeCandidateCpuCapacity(input: {
    instanceId: string;
    isLocal: boolean;
    machineId?: string;
    cpuCount?: number;
    machineActiveLeases: number;
  }): Promise<FactoryPlacementCandidateHost["cpuCapacity"]> {
    const sampledAt = now();
    const machineId = input.machineId?.trim();
    if (machineId && deps.factoryCpu) {
      const resourceId = deps.factoryCpu.resource(machineId);
      if (resourceId) {
        try {
          const probe = await deps.factoryCpu.perform({
            action: "status",
            resourceId,
            requestId: `probe-${input.instanceId}-${sampledAt}`,
          });
          if (probe === null || probe.state === "ended") {
            // ResourceCheckoutAuthority.factoryCpu() returns `null` for an unknown synthetic
            // requestId (or `state: "ended"` on prior ended requests) when the authority is
            // reachable; actual slot reservation is enforced atomically on `action: "reserve"`.
            const totalSlots = Math.max(1, input.cpuCount ?? 2);
            const freeSlots = Math.max(0, totalSlots - input.machineActiveLeases);
            return {
              status: freeSlots > 0 ? "available" : "busy",
              freeSlots,
              totalSlots,
              sampledAt,
            };
          }
          if (probe.state === "granted") {
            return { status: "available", freeSlots: 1, sampledAt };
          }
          return { status: "unavailable", freeSlots: 0, sampledAt };
        } catch {
          return { status: "unavailable", freeSlots: 0, sampledAt };
        }
      }
    }

    if (!input.isLocal && deps.probePeerLoadStatus) {
      const load = await probePeerLoadCached(input.instanceId);
      if (load && typeof load.cpuCount === "number" && load.cpuCount > 0) {
        const estimatedCapacity = Math.max(1, Math.floor(load.cpuCount / 2));
        const active = Math.max(load.activeTurnCount ?? 0, input.machineActiveLeases);
        const freeSlots = Math.max(0, estimatedCapacity - active);
        return {
          status: freeSlots > 0 ? "available" : "busy",
          freeSlots,
          totalSlots: estimatedCapacity,
          sampledAt,
        };
      }
    }

    const defaultSlots = Math.max(1, Math.floor((input.cpuCount ?? 4) / 2));
    const freeSlots = Math.max(0, defaultSlots - input.machineActiveLeases);
    return { status: freeSlots > 0 ? "available" : "busy", freeSlots, totalSlots: defaultSlots, sampledAt };
  }

  async function discoverCandidates(input: {
    projectKey: string;
    repositoryKey: string;
    existingOwningInstanceId?: string;
  }): Promise<FactoryPlacementCandidateHost[]> {
    const local = deps.localIdentity();
    const issues = deps.listPersistedIssues(input.projectKey);
    const { byInstance, byMachine } = activeLeaseCounts(input.projectKey, issues);
    const normalizedRepoKey = normalizeCanonicalRepositoryKey(input.repositoryKey) ?? input.repositoryKey.toLowerCase();

    const localMachineLeases = local.machineId
      ? (byMachine.get(local.machineId) ?? byInstance.get(local.instanceId) ?? 0)
      : (byInstance.get(local.instanceId) ?? 0);
    const localCpu = await probeCandidateCpuCapacity({
      instanceId: local.instanceId,
      isLocal: true,
      machineId: local.machineId,
      machineActiveLeases: localMachineLeases,
    });

    const candidates: FactoryPlacementCandidateHost[] = [
      {
        instanceId: local.instanceId,
        instanceLabel: local.instanceLabel,
        isLocal: true,
        status: "connected",
        ...(local.machineId ? { machineId: local.machineId } : {}),
        repositoryKey: normalizedRepoKey,
        ownerProjectKey: input.projectKey,
        hasCheckout: true,
        canDispatchThreads: true,
        ...(local.availableBackends ? { availableBackends: local.availableBackends } : {}),
        isOutpost: local.isOutpost,
        effectiveRole: local.effectiveRole,
        isContainedOutpost: local.isContainedOutpost,
        isAlwaysOn: local.isAlwaysOn,
        isInteractive: local.isInteractive,
        cpuCapacity: localCpu,
        activeLeaseCount: byInstance.get(local.instanceId) ?? 0,
        machineActiveLeaseCount: localMachineLeases,
        ...(input.existingOwningInstanceId === local.instanceId ? { ownsExistingThread: true } : {}),
      },
    ];

    const peers = deps.listPlacementPeers();
    const peerCandidates = await Promise.all(
      peers.map(async (peer): Promise<FactoryPlacementCandidateHost | undefined> => {
        if (!peer.instanceId || peer.instanceId === local.instanceId) return undefined;
        const canDispatch = peer.status === "connected"
          && peer.capabilities.includes("turn_control")
          && peer.capabilities.includes("thread_navigation");
        const peerProject = peer.status === "connected"
          ? await resolvePeerProjectCached(peer.instanceId, normalizedRepoKey)
          : undefined;
        const peerMachineLeases = peer.machineId
          ? (byMachine.get(peer.machineId) ?? byInstance.get(peer.instanceId) ?? 0)
          : (byInstance.get(peer.instanceId) ?? 0);
        const cpuCapacity = peer.status === "connected" && peerProject
          ? await probeCandidateCpuCapacity({
            instanceId: peer.instanceId,
            isLocal: false,
            machineId: peer.machineId,
            cpuCount: peer.cpuCount,
            machineActiveLeases: peerMachineLeases,
          })
          : { status: "unavailable" as const, freeSlots: 0, sampledAt: now() };

        return {
          instanceId: peer.instanceId,
          instanceLabel: peer.label,
          isLocal: false,
          status: peer.status,
          ...(peer.machineId ? { machineId: peer.machineId } : {}),
          repositoryKey: normalizedRepoKey,
          ownerProjectKey: peerProject?.ownerProjectKey ?? "",
          hasCheckout: Boolean(peerProject?.ownerProjectKey),
          canDispatchThreads: canDispatch,
          ...(peerProject?.availableBackends ? { availableBackends: peerProject.availableBackends } : {}),
          isOutpost: peer.isOutpost,
          effectiveRole: peer.effectiveRole,
          isContainedOutpost: peer.isContainedOutpost,
          isAlwaysOn: peer.isAlwaysOn,
          isInteractive: peer.isInteractive,
          cpuCapacity,
          activeLeaseCount: byInstance.get(peer.instanceId) ?? 0,
          machineActiveLeaseCount: peerMachineLeases,
          ...(input.existingOwningInstanceId === peer.instanceId ? { ownsExistingThread: true } : {}),
        };
      }),
    );

    for (const candidate of peerCandidates) {
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  async function listPlacementHosts(projectKey: string): Promise<FactoryPlacementHostSummary[]> {
    const repositoryKey = (await deps.resolveRepositoryKey(projectKey)) ?? projectKey;
    const candidates = await discoverCandidates({ projectKey, repositoryKey });
    return candidates.map((host) => ({
      instanceId: host.instanceId,
      instanceLabel: host.instanceLabel,
      isLocal: host.isLocal,
      status: host.status,
      ...(host.machineId ? { machineId: host.machineId } : {}),
      hasCheckout: host.hasCheckout,
      canDispatchThreads: host.canDispatchThreads,
      isOutpost: host.isOutpost,
      effectiveRole: host.effectiveRole,
      isContainedOutpost: host.isContainedOutpost,
      isAlwaysOn: host.isAlwaysOn,
      ...(host.isInteractive !== undefined ? { isInteractive: host.isInteractive } : {}),
      cpuAvailable: host.cpuCapacity.status === "available" && (host.cpuCapacity.freeSlots ?? 1) > 0,
      activeLeaseCount: host.activeLeaseCount,
    }));
  }

  async function reserveCpuCheckoutIfBound(
    host: FactoryPlacementCandidateHost,
    issueId: string,
  ): Promise<{ ok: true; requestId?: string } | { ok: false; detail: string }> {
    const machineId = host.machineId?.trim();
    if (!machineId || !deps.factoryCpu) return { ok: true };
    const resourceId = deps.factoryCpu.resource(machineId);
    if (!resourceId) return { ok: true };
    const requestId = `factory-dl-${issueId}-${now()}-${++cpuReqSeq}`;
    try {
      const reply = await deps.factoryCpu.perform({
        action: "reserve",
        resourceId,
        requestId,
      });
      if (
        reply
        && reply.state === "granted"
        && reply.requestId === requestId
        && reply.resourceId === resourceId
        && reply.deadlineAt > now()
      ) {
        return { ok: true, requestId };
      }
      if (reply && reply.state === "granted") {
        // Release stale-deadline or mismatched grant immediately so it never leaks a CPU slot.
        await deps.factoryCpu.perform({
          action: "release",
          resourceId,
          requestId,
        }).catch(() => undefined);
      }
      return {
        ok: false,
        detail: `Physical-machine CPU checkout '${resourceId}' on ${host.instanceLabel} refused or returned stale capacity.`,
      };
    } catch (error) {
      return {
        ok: false,
        detail: `Physical-machine CPU checkout '${resourceId}' on ${host.instanceLabel} failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async function releaseCpuCheckout(lease: FactoryExecutionLease): Promise<void> {
    if (!lease.cpuCheckoutRequestId || !lease.machineId || !deps.factoryCpu) return;
    const resourceId = deps.factoryCpu.resource(lease.machineId);
    if (!resourceId) return;
    await deps.factoryCpu.perform({
      action: "release",
      resourceId,
      requestId: lease.cpuCheckoutRequestId,
    }).catch(() => undefined);
  }

  async function dispatchThread(input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    policy?: FactoryPolicy;
    reserveDispatch?: () => void;
    existingThreadId?: string;
    existingWorktreePath?: string;
  }) {
    const refinery = await deps.evaluateRefineryAuthority(input.projectKey);
    const refineryEpoch = refinery.epoch ?? 0;
    const local = deps.localIdentity();
    const config = deps.readDeliveryLoopConfig(input.projectKey);
    const repositoryKey = (await deps.resolveRepositoryKey(input.projectKey)) ?? input.projectKey;

    const existingParsed = input.existingThreadId ? parseThreadUrl(input.existingThreadId) : undefined;
    const existingOwningInstanceId = existingParsed?.instanceId
      ?? input.issue.executionLease?.hostInstanceId
      ?? (input.existingThreadId ? local.instanceId : undefined);

    const candidates = await discoverCandidates({
      projectKey: input.projectKey,
      repositoryKey,
      existingOwningInstanceId,
    });

    const selection = selectFactoryPlacementHost({
      repositoryKey,
      refineryAuthorized: refinery.authorized,
      refineryDetail: refinery.detail,
      issue: input.issue,
      localPolicy: config?.placement ?? input.policy?.placement,
      repoPolicy: input.policy?.repoPlacement,
      ownerLogins: config?.ownerLogins ?? [],
      candidates,
      ...(existingOwningInstanceId ? { existingThreadHostInstanceId: existingOwningInstanceId } : {}),
    });

    if (!selection.ok) {
      return {
        placed: false,
        blockReason: selection.blockReason,
        blockDetail: selection.detail,
      };
    }

    const chosen = selection.host;
    const canReuseOnChosen = Boolean(
      input.existingThreadId
      && (existingOwningInstanceId === chosen.instanceId || (!existingParsed?.instanceId && chosen.isLocal)),
    );
    if (input.workMode === "worktree" && input.issue.adoptedThread && !canReuseOnChosen) {
      return {
        placed: false,
        blockReason: "pinned_host_unavailable" as const,
        blockDetail: "The adopted thread's host does not satisfy the current placement requirements.",
      };
    }
    const cpuReservation = await reserveCpuCheckoutIfBound(chosen, input.issue.id);
    if (!cpuReservation.ok) {
      const blockReason = selection.requirement.requiredContainedOutpost
        ? (selection.requirement.externalContributorTriggered
          ? "external_pr_requires_contained_outpost" as const
          : "no_contained_outpost_available" as const)
        : selection.requirement.pinnedInstanceId
          ? "pinned_host_unavailable" as const
          : "no_eligible_host_with_capacity" as const;
      return {
        placed: false,
        blockReason,
        blockDetail: cpuReservation.detail,
      };
    }

    const recordPendingDispatch = (): void => {
      setBoundedCacheEntry(
        pendingDispatchedLeases,
        `${input.projectKey}\0${input.issue.id}`,
        {
          projectKey: input.projectKey,
          issueId: input.issue.id,
          hostInstanceId: chosen.instanceId,
          ...(chosen.machineId ? { machineId: chosen.machineId } : {}),
          dispatchedAt: now(),
        },
        MAX_PENDING_DISPATCHED_LEASES,
      );
    };

    try {
      input.reserveDispatch?.();
      if (chosen.isLocal) {
        const result = await deps.dispatchLocal({
          projectKey: input.projectKey,
          projectDir: input.projectDir,
          workMode: input.workMode,
          prompt: input.prompt,
          issue: input.issue,
          action: input.action,
          ...(canReuseOnChosen && input.existingThreadId ? { existingThreadId: input.existingThreadId } : {}),
          ...(canReuseOnChosen && input.existingWorktreePath
            ? { existingWorktreePath: input.existingWorktreePath }
            : {}),
        });
        recordPendingDispatch();
        return {
          placed: true,
          threadId: result.threadId,
          ...(result.worktreePath ? { worktreePath: result.worktreePath } : {}),
          hostLabel: result.hostLabel ?? chosen.instanceLabel,
          hostInstanceId: chosen.instanceId,
          ...(chosen.machineId ? { machineId: chosen.machineId } : {}),
          ownerProjectKey: chosen.ownerProjectKey,
          isContainedOutpost: chosen.isContainedOutpost,
          ...(cpuReservation.requestId ? { cpuCheckoutRequestId: cpuReservation.requestId } : {}),
          refineryEpoch,
          ...(result.reusedOwningThread !== undefined ? { reusedOwningThread: result.reusedOwningThread } : {}),
        };
      }

      const remoteResult = await deps.dispatchRemote({
        localProjectKey: input.projectKey,
        instanceId: chosen.instanceId,
        hostLabel: chosen.instanceLabel,
        ownerProjectKey: chosen.ownerProjectKey,
        workMode: input.workMode,
        prompt: input.prompt,
        issue: input.issue,
        action: input.action,
        ...(canReuseOnChosen && input.existingThreadId ? { existingThreadId: input.existingThreadId } : {}),
        ...(canReuseOnChosen && input.existingWorktreePath
          ? { existingWorktreePath: input.existingWorktreePath }
          : {}),
      });
      const parsedReturned = parseThreadUrl(remoteResult.threadId);
      const canonicalThreadRef = parsedReturned?.instanceId === chosen.instanceId
        ? remoteResult.threadId
        : buildThreadUrl({
          backend: parsedReturned?.backend ?? "codex",
          threadId: parsedReturned?.threadId ?? remoteResult.threadId,
          instanceId: chosen.instanceId,
        });
      recordPendingDispatch();
      return {
        placed: true,
        threadId: canonicalThreadRef,
        ...(remoteResult.worktreePath ? { worktreePath: remoteResult.worktreePath } : {}),
        hostLabel: remoteResult.hostLabel ?? chosen.instanceLabel,
        hostInstanceId: chosen.instanceId,
        ...(chosen.machineId ? { machineId: chosen.machineId } : {}),
        ownerProjectKey: chosen.ownerProjectKey,
        isContainedOutpost: chosen.isContainedOutpost,
        ...(cpuReservation.requestId ? { cpuCheckoutRequestId: cpuReservation.requestId } : {}),
        refineryEpoch,
        ...(remoteResult.reusedOwningThread !== undefined
          ? { reusedOwningThread: remoteResult.reusedOwningThread }
          : {}),
      };
    } catch (error) {
      if (cpuReservation.requestId && chosen.machineId && deps.factoryCpu) {
        const resourceId = deps.factoryCpu.resource(chosen.machineId);
        if (resourceId) {
          await deps.factoryCpu.perform({
            action: "release",
            resourceId,
            requestId: cpuReservation.requestId,
          }).catch(() => undefined);
        }
      }
      throw error;
    }
  }

  function resolveRemoteInstanceId(taskRef: string): string | undefined {
    const parsed = parseThreadUrl(taskRef);
    const localId = deps.localIdentity().instanceId;
    if (!parsed?.instanceId || parsed.instanceId === localId) return undefined;
    return parsed.instanceId;
  }

  async function readTaskStatus(
    taskId: string,
    options?: { previousAssistantMessageId?: string },
  ): Promise<ObservedDeliveryLoopTaskStatus | undefined> {
    const remoteInstanceId = resolveRemoteInstanceId(taskId);
    if (remoteInstanceId) {
      return await deps.readRemoteTaskStatus(remoteInstanceId, taskId, options);
    }
    return await deps.readLocalTaskStatus(taskId, options);
  }

  async function interruptThread(input: { projectKey: string; threadId: string; reason: string }): Promise<void> {
    const remoteInstanceId = resolveRemoteInstanceId(input.threadId);
    if (remoteInstanceId) {
      await deps.interruptRemoteThread({
        instanceId: remoteInstanceId,
        threadId: input.threadId,
        reason: input.reason,
      });
      return;
    }
    await deps.interruptLocalThread(input);
  }

  async function cleanupThreadWorktree(input: {
    projectKey: string;
    threadId: string;
    worktreePath?: string;
    reason: string;
  }): Promise<void> {
    const remoteInstanceId = resolveRemoteInstanceId(input.threadId);
    if (remoteInstanceId) {
      await deps.cleanupRemoteWorktree({
        instanceId: remoteInstanceId,
        threadId: input.threadId,
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        reason: input.reason,
      });
      return;
    }
    await deps.cleanupLocalWorktree(input);
  }

  async function checkLeaseReality(
    _projectKey: string,
    issue: FactoryDeliveryLoopIssueInput,
    lease: FactoryExecutionLease,
  ): Promise<FactoryLeaseRealityCheck> {
    if (issue.pr && (issue.pr.state === "open" || issue.pr.state === "merged") && lease.category === "implement") {
      return {
        kind: "pr_opened",
        prNumber: issue.pr.number,
        prUrl: issue.pr.url,
        detail: `PR #${issue.pr.number} is already ${issue.pr.state}.`,
      };
    }

    const localId = deps.localIdentity().instanceId;
    const isRemote = lease.hostInstanceId !== localId && lease.hostInstanceId !== "local";
    if (isRemote) {
      const peer = deps.listPlacementPeers().find((entry) => entry.instanceId === lease.hostInstanceId);
      if (!peer || peer.status !== "connected") {
        // Do not set `clearOwningThread: true` when a peer is merely disconnected:
        // Refinery handoff must hold admission fail-closed until either the peer
        // reconnects or the lease expires past TTL + grace.
        return {
          kind: "abandoned",
          reason: `Executing peer '${lease.hostLabel ?? peer?.label ?? "Unknown peer"}' is ${peer?.status ?? "not enrolled"}.`,
          clearOwningThread: false,
        };
      }
    }

    try {
      const observed = isRemote
        ? await deps.readRemoteTaskStatus(lease.hostInstanceId, lease.threadRef, {
          ...(issue.liveTask?.previousAssistantMessageId
            ? { previousAssistantMessageId: issue.liveTask.previousAssistantMessageId }
            : {}),
        })
        : await deps.readLocalTaskStatus(lease.threadRef, {
          ...(issue.liveTask?.previousAssistantMessageId
            ? { previousAssistantMessageId: issue.liveTask.previousAssistantMessageId }
            : {}),
        });
      if (!observed || observed.status === "running") {
        return {
          kind: "thread_active",
          detail: `Owning thread on ${lease.hostLabel ?? lease.hostInstanceId} is still actively running.`,
        };
      }
      if (observed.status === "completed") {
        return {
          kind: "thread_completed",
          detail: `Owning thread on ${lease.hostLabel ?? lease.hostInstanceId} completed.`,
        };
      }
      return {
        kind: "abandoned",
        reason: observed.failureReason ?? "Owning thread ended without completing.",
        clearOwningThread: true,
      };
    } catch (error) {
      if (isMissingOrArchivedThreadError(error)) {
        return {
          kind: "abandoned",
          reason: error instanceof Error ? error.message : "Owning thread is missing or archived.",
          clearOwningThread: true,
        };
      }
      return {
        kind: "uncertain",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    listPlacementHosts,
    discoverCandidates,
    dispatchThread,
    readTaskStatus,
    interruptThread,
    cleanupThreadWorktree,
    checkLeaseReality,
    releaseCpuCheckout,
  };
}
