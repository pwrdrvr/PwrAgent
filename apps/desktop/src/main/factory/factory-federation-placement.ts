import { factoryPeerDenialGuidance } from "./factory-peer-access";
import { randomUUID } from "node:crypto";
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
  FederationLoadStatus,
  FederationPeerRole,
} from "@pwragent/shared/contracts/federation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  resolveFactoryAvailability,
  strictestFactoryAvailability,
  unknownFactoryAvailability,
  type FactoryAvailabilitySnapshot,
  type ResolvedFactoryAvailability,
} from "@pwragent/shared/factory-availability";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryExecutionLease,
  FactoryHostResources,
  FactoryPeerReachState,
  FactoryPlacementBlockReason,
  FactoryPlacementExplanation,
  FactoryPlacementHolder,
  FactoryPlacementHostSummary,
} from "@pwragent/shared/factory-delivery-loop";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import type { FactoryDispatchIntentStore, FactoryHeldThread } from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryWorkHolders } from "@pwragent/owner-core/factory-work-holders";
import {
  factoryDispatchItemKey,
  type FactoryDispatchIntent,
  type FactoryDispatchRefusal,
  type FactoryPeerDispatchResponse,
} from "@pwragent/shared/factory-dispatch";
import { FACTORY_FEDERATION_V3_CAPABILITY } from "@pwragent/shared/factory-fleet";
import { factoryThreadHost } from "@pwragent/shared/factory-placement";
import type { ObservedDeliveryLoopTaskStatus } from "./factory-delivery-loop-github";
import { hasFederationErrorCode } from "../federation/federation-rpc";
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

export interface FactoryPeerProjectMatch {
  ownerProjectKey: string;
  availableBackends?: readonly string[];
}

export interface FactoryPeerLoad {
  loadAvg1m?: number;
  cpuCount?: number;
  activeTurnCount?: number;
  availableMemoryBytes?: number;
  totalMemoryBytes?: number;
  sampledAt?: number;
}

/** The peer's version has no method for the request, as opposed to refusing it or failing to answer. */
export class FactoryPeerUnsupportedError extends Error {
  constructor(message = "This machine's PwrAgent version does not support Factory federation.") {
    super(message);
    this.name = "FactoryPeerUnsupportedError";
  }
}

/** The owner answered and will not run this dispatch. */
export class FactoryDispatchRefusedError extends Error {
  constructor(readonly reason: FactoryDispatchRefusal, detail: string) {
    super(detail);
    this.name = "FactoryDispatchRefusedError";
  }
}

/** Answers given before any handler runs, so the peer cannot have started anything. */
const NOT_HANDLED_CODES = [
  "method_not_found", "capability_denied", "forbidden", "instance_shutting_down", "deadline_expired",
  "missing_target", "target_unavailable", "protocol_mismatch",
  "relay_not_authorized", "relay_hop_limit", "relay_origin_mismatch",
] as const;

const PWF3_NOT_HANDLED_CODES = new Set<number>([
  WireErrorCode.ERR_SCOPE_DENIED,
  WireErrorCode.ERR_PROFILE_UNSUPPORTED,
  WireErrorCode.ERR_UNSUPPORTED_VERSION,
  WireErrorCode.ERR_UPGRADE_REQUIRED,
  WireErrorCode.ERR_PEER_REVOKED,
  WireErrorCode.ERR_AUTH_FAILED,
  WireErrorCode.ERR_LINK_ORIGIN_FENCED,
  WireErrorCode.ERR_INVALID_REQUEST,
]);

const PWF3_WIRE_ERROR_NAMES = new Map<number, string>(
  Object.entries(WireErrorCode).map(([name, code]) => [code, name]),
);

function pwf3WireErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "number") {
    return undefined;
  }
  return PWF3_WIRE_ERROR_NAMES.has(error.code) ? error.code : undefined;
}

/** Anything else, including a timeout or a dropped connection, leaves the outcome unknown. */
export function factoryDispatchNeverRan(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "uncertain" in error && error.uncertain === true) {
    return false;
  }
  const wireCode = pwf3WireErrorCode(error);
  return error instanceof FactoryDispatchRefusedError
    || (wireCode !== undefined && PWF3_NOT_HANDLED_CODES.has(wireCode))
    || NOT_HANDLED_CODES.some((code) => hasFederationErrorCode(error, code));
}

const REFUSAL_BLOCK_REASON: Record<
  Exclude<FactoryDispatchRefusal, "start_failed">,
  FactoryPlacementBlockReason
> = {
  not_coordinator: "refinery_not_authorized",
  not_accepting_work: "hosts_not_accepting_work",
  not_enrolled: "hosts_not_accepting_work",
  no_checkout: "no_eligible_host_with_capacity",
  isolation_unavailable: "no_contained_outpost_available",
  key_retired: "dispatch_unconfirmed",
};

/** What a peer's owner decided: when it takes work, and whether this coordinator may manage it. */
type FactoryPeerWillingness = FactoryAvailabilitySnapshot & { enrolled?: boolean };

type ReadPeerAvailability = (instanceId: string) => Promise<FactoryPeerWillingness | undefined>;

/** An empty capability list means the directory has no version information yet. */
export function canReadFactoryPlan(peer: FactoryPlacementPeerInfo): boolean {
  return !peer.capabilities.length || peer.capabilities.includes(FACTORY_FEDERATION_V3_CAPABILITY);
}

interface AvailabilityConnection {
  supportsPlans: boolean;
  requiresKeyedDispatch: boolean;
  pending?: Promise<ResolvedFactoryAvailability | undefined>;
}

export interface FactoryFederationPlacementDeps {
  localIdentity: () => FactoryPlacementLocalIdentity;
  resolveRepositoryKey: (projectKey: string) => Promise<string | undefined>;
  evaluateRefineryAuthority: (projectKey: string) => Promise<FactoryRefineryAuthorityDecision>;
  readDeliveryLoopConfig: (projectKey: string) => FactoryDeliveryLoopConfig | undefined;
  listPersistedIssues: (projectKey: string) => readonly FactoryDeliveryLoopIssueInput[];
  listPlacementPeers: () => readonly FactoryPlacementPeerInfo[];
  /** Undefined means the peer answered and has no checkout. Throw when it could not or would not answer. */
  discoverPeerProject: (
    instanceId: string,
    repositoryKey: string,
  ) => Promise<FactoryPeerProjectMatch | undefined>;
  probePeerLoadStatus?: (instanceId: string) => Promise<FactoryPeerLoad | undefined>;
  probeLocalLoadStatus?: () => Promise<FactoryPeerLoad | undefined>;
  readLocalAvailability?: () => FactoryAvailabilitySnapshot | undefined;
  /** Scope the reader to this discovery listing. Undefined answers mean unsupported, silence rejects. */
  peerAvailabilityFor?: (peers: readonly FactoryPlacementPeerInfo[]) => ReadPeerAvailability;
  /** The machines of a shared project. Undefined when the project is not shared. */
  projectMembers?: (repositoryKey: string) => readonly string[] | undefined;
  localEnrolled?: () => boolean;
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
    dispatchKey: string;
    /** True when the owner can answer about a key. */
    keyed: boolean;
    repositoryKey: string;
    refineryEpoch: number;
    requiresContainment: boolean;
    ignoreSoftAvailability: boolean;
    /** Call once, immediately before the first request that can start work. */
    beforeEffect: () => void;
  }) => Promise<{
    threadId: string;
    worktreePath?: string;
    hostLabel?: string;
    reusedOwningThread?: boolean;
  }>;
  dispatchIntents?: FactoryDispatchIntentStore;
  /** Which machine holds each item of a project that several machines share. */
  workHolders?: Pick<FactoryWorkHolders, "placedByOther" | "claim" | "confirm" | "release">;
  /** The live thread on this machine that already has the item. No coordinator means this instance placed it. */
  findHeldThread?: (
    repositoryKey: string, workItemKey: string,
  ) => Promise<(FactoryHeldThread & { coordinatorId?: string }) | undefined>;
  settleRemoteDispatch?: (instanceId: string, dispatchKey: string) => Promise<FactoryPeerDispatchResponse>;
  createDispatchKey?: () => string;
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
    explanations?: FactoryPlacementExplanation[];
    heldBy?: FactoryPlacementHolder;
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
    /** Present for a remote dispatch. Saved with the item, it acknowledges the thread. */
    dispatchKey?: string;
    recoveredOwningThread?: { threadId: string; worktreePath?: string };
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
/** Shorter than the success TTL: long enough that one tick asks a failing peer once, not once per item. */
const PEER_FAILURE_CACHE_TTL_MS = 5_000;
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

type PeerProjectLookup =
  | { reach: "ready"; project: FactoryPeerProjectMatch }
  | { reach: Exclude<FactoryPeerReachState, "ready">; detail: string };

/** Explains why a connected peer could not name its checkout. */
export function classifyFactoryPeerFailure(
  error: unknown,
): { reach: "denied" | "unsupported" | "stale"; detail: string } {
  const wireCode = pwf3WireErrorCode(error);
  if (wireCode !== undefined) {
    const wireName = PWF3_WIRE_ERROR_NAMES.get(wireCode)!;
    if (
      wireCode === WireErrorCode.ERR_PROFILE_UNSUPPORTED
      || wireCode === WireErrorCode.ERR_UNSUPPORTED_VERSION
      || wireCode === WireErrorCode.ERR_UPGRADE_REQUIRED
    ) {
      return {
        reach: "unsupported",
        detail: `Its PwrAgent version does not support Factory federation (${wireName}). Update PwrAgent on that machine.`,
      };
    }
    const guidance = factoryPeerDenialGuidance(wireCode);
    if (guidance) return { reach: "denied", detail: `The peer refused Factory access (${wireName}). ${guidance}` };
    if (wireCode === WireErrorCode.ERR_DEADLINE_EXCEEDED) {
      return {
        reach: "stale",
        detail: `Factory status request timed out (${wireName}), so its checkout is unconfirmed.`,
      };
    }
    if (wireCode === WireErrorCode.ERR_PEER_DISCONNECTED || wireCode === WireErrorCode.ERR_PEER_OFFLINE) {
      return {
        reach: "stale",
        detail: `The peer disconnected before answering (${wireName}), so its checkout is unconfirmed.`,
      };
    }
    if (
      wireCode === WireErrorCode.ERR_INVALID_REQUEST
      || wireCode === WireErrorCode.ERR_PROTOCOL_VIOLATION
      || wireCode === WireErrorCode.ERR_ITEM_TOO_LARGE
      || wireCode === WireErrorCode.ERR_FRAME_TOO_LARGE
    ) {
      return {
        reach: "stale",
        detail: `Factory status request failed validation (${wireName}), so its checkout is unconfirmed.`,
      };
    }
    return {
      reach: "stale",
      detail: `Factory status request failed on the peer (${wireName}), so its checkout is unconfirmed.`,
    };
  }
  if (error instanceof FactoryPeerUnsupportedError || hasFederationErrorCode(error, "method_not_found")) {
    return {
      reach: "unsupported",
      detail: "Its PwrAgent version does not support Factory federation. Update PwrAgent on that machine.",
    };
  }
  if (hasFederationErrorCode(error, "capability_denied") || hasFederationErrorCode(error, "forbidden")) {
    return {
      reach: "denied",
      detail: `The peer refused Factory access. ${factoryPeerDenialGuidance("capability_denied")}`,
    };
  }
  return {
    reach: "stale",
    detail: "It is connected but did not answer, so its checkout is unconfirmed.",
  };
}

export function factoryPeerLoad(load: FederationLoadStatus): FactoryPeerLoad {
  return {
    loadAvg1m: load.loadAvg1,
    ...(load.cpuCount !== undefined ? { cpuCount: load.cpuCount } : {}),
    availableMemoryBytes: load.availableMemoryBytes,
    ...(load.totalMemoryBytes !== undefined ? { totalMemoryBytes: load.totalMemoryBytes } : {}),
    sampledAt: load.sampledAt,
  };
}

function hostResources(load: FactoryPeerLoad | undefined, now: number): FactoryHostResources | undefined {
  if (!load) return undefined;
  return {
    sampledAt: load.sampledAt ?? now,
    ...(load.availableMemoryBytes !== undefined ? { availableMemoryBytes: load.availableMemoryBytes } : {}),
    ...(load.totalMemoryBytes !== undefined ? { totalMemoryBytes: load.totalMemoryBytes } : {}),
    ...(load.cpuCount !== undefined ? { cpuCount: load.cpuCount } : {}),
    // Windows always reports 0, which would read as an idle machine.
    ...(load.loadAvg1m ? { loadAvg1m: load.loadAvg1m } : {}),
  };
}

export function createFactoryFederationPlacementService(
  deps: FactoryFederationPlacementDeps,
): FactoryFederationPlacementService {
  const now = deps.now ?? Date.now;
  const peerProjectCache = new Map<string, { fetchedAt: number; ttlMs: number; lookup: PeerProjectLookup }>();
  const inFlightPeerProjects = new Map<string, Promise<PeerProjectLookup>>();
  const peerLoadCache = new Map<string, { fetchedAt: number; load?: FactoryPeerLoad }>();
  const inFlightPeerLoads = new Map<string, Promise<FactoryPeerLoad | undefined>>();
  /** Kept after a peer disconnects, so a planned departure still explains its absence. */
  const lastPeerAvailability = new Map<
    string,
    { connection: AvailabilityConnection; fetchedAt: number; snapshot?: FactoryPeerWillingness; silent?: boolean }
  >();
  let availabilityConnections = new Map<string, AvailabilityConnection>();
  /** When each host last failed to say what became of a dispatch. */
  const unconfirmedHosts = new Map<string, number>();
  /**
   * Tracks leases dispatched earlier in the same tick (before `saveIssuesBatch` commits)
   * so sequential multi-dispatch ticks spread across hosts instead of piling onto one host.
   */
  const pendingDispatchedLeases = new Map<
    string,
    { projectKey: string; issueId: string; hostInstanceId: string; machineId?: string; dispatchedAt: number }
  >();
  let cpuReqSeq = 0;

  /** A negative age means the clock was set back, and says nothing about how old the entry is. */
  function isFresh(since: number, ttlMs: number): boolean {
    const age = now() - since;
    return age >= 0 && age < ttlMs;
  }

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
      pending.dispatchedAt = Math.min(pending.dispatchedAt, currentNow);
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
  ): Promise<PeerProjectLookup> {
    const cacheKey = `${instanceId}\0${repositoryKey}`;
    const cached = peerProjectCache.get(cacheKey);
    if (cached && isFresh(cached.fetchedAt, cached.ttlMs)) {
      return cached.lookup;
    }
    const existingInFlight = inFlightPeerProjects.get(cacheKey);
    if (existingInFlight) {
      return await existingInFlight;
    }
    const fetchPromise = (async () => {
      let lookup: PeerProjectLookup;
      let ttlMs = PEER_DISCOVERY_CACHE_TTL_MS;
      try {
        const project = await deps.discoverPeerProject(instanceId, repositoryKey);
        lookup = project
          ? { reach: "ready", project }
          : { reach: "no_checkout", detail: "It has no checkout of this repository." };
      } catch (error) {
        lookup = classifyFactoryPeerFailure(error);
        ttlMs = PEER_FAILURE_CACHE_TTL_MS;
      } finally {
        inFlightPeerProjects.delete(cacheKey);
      }
      setBoundedCacheEntry(
        peerProjectCache,
        cacheKey,
        { fetchedAt: now(), ttlMs, lookup },
        MAX_PEER_PROJECT_CACHE_ENTRIES,
      );
      return lookup;
    })();
    inFlightPeerProjects.set(cacheKey, fetchPromise);
    return await fetchPromise;
  }

  async function probeLoadCached(
    instanceId: string,
    probe: (() => Promise<FactoryPeerLoad | undefined>) | undefined,
  ): Promise<FactoryPeerLoad | undefined> {
    if (!probe) return undefined;
    const cached = peerLoadCache.get(instanceId);
    if (cached && isFresh(cached.fetchedAt, PEER_LOAD_CACHE_TTL_MS)) {
      return cached.load;
    }
    const existingInFlight = inFlightPeerLoads.get(instanceId);
    if (existingInFlight) {
      return await existingInFlight;
    }
    const probePromise = (async () => {
      let load: FactoryPeerLoad | undefined;
      try {
        load = await probe();
      } catch {
        load = undefined;
      } finally {
        inFlightPeerLoads.delete(instanceId);
      }
      setBoundedCacheEntry(peerLoadCache, instanceId, { fetchedAt: now(), load }, MAX_PEER_LOAD_CACHE_ENTRIES);
      return load;
    })();
    inFlightPeerLoads.set(instanceId, probePromise);
    return await probePromise;
  }

  async function probePeerLoadCached(instanceId: string): Promise<FactoryPeerLoad | undefined> {
    const probe = deps.probePeerLoadStatus;
    return await probeLoadCached(instanceId, probe ? async () => await probe(instanceId) : undefined);
  }

  /** A disconnected or removed peer loses both its TTL and its outstanding read. */
  function observeConnections(peers: readonly FactoryPlacementPeerInfo[]): void {
    const current = new Map<string, AvailabilityConnection>();
    for (const peer of peers) {
      if (peer.status !== "connected") continue;
      const keyed = peer.capabilities.includes(FACTORY_FEDERATION_V3_CAPABILITY);
      const previous = availabilityConnections.get(peer.instanceId);
      // Losing a migrated peer's self row can hide v3 without changing its owner's rules.
      const last = lastPeerAvailability.get(peer.instanceId);
      const requiresKeyedDispatch = keyed
        || previous?.requiresKeyedDispatch === true
        || last?.connection.requiresKeyedDispatch === true
        || last?.snapshot?.enrolled === true;
      const supportsPlans = requiresKeyedDispatch ? keyed : canReadFactoryPlan(peer);
      const unchanged = previous?.supportsPlans === supportsPlans
        && previous.requiresKeyedDispatch === requiresKeyedDispatch;
      current.set(peer.instanceId, unchanged ? previous : { supportsPlans, requiresKeyedDispatch });
    }
    availabilityConnections = current;
  }

  /**
   * The owner's plan, resolved with this machine's clock. Silence from a peer
   * that has a plan never reads as willingness: it falls back to the last plan
   * received, and otherwise declines new work.
   */
  async function resolvePeerAvailability(
    instanceId: string,
    connection: AvailabilityConnection | undefined,
    read: ReadPeerAvailability | undefined,
  ): Promise<ResolvedFactoryAvailability | undefined> {
    if (!read) return undefined;
    const last = lastPeerAvailability.get(instanceId);
    const resolveKnown = (): ResolvedFactoryAvailability | undefined =>
      last?.snapshot ? resolveFactoryAvailability(last.snapshot, now()) : undefined;
    const resolveSilent = (): ResolvedFactoryAvailability | undefined => {
      // The owner's schedule still applies, but silence cannot confirm willingness.
      const restriction = resolveKnown();
      const unknown = unknownFactoryAvailability("It did not report whether it is accepting work.");
      return restriction ? strictestFactoryAvailability([restriction, unknown]) : unknown;
    };
    if (!connection) return resolveKnown();
    const current = () => availabilityConnections.get(instanceId) === connection;
    const retired = () => unknownFactoryAvailability("The connection changed during placement.");
    if (!current()) return retired();
    if (last?.connection === connection
      && isFresh(last.fetchedAt, last.silent ? PEER_FAILURE_CACHE_TTL_MS : PEER_LOAD_CACHE_TTL_MS)) {
      return last.silent ? resolveSilent() : resolveKnown();
    }
    if (connection.pending) return await connection.pending;
    connection.pending = (async () => {
      try {
        const snapshot = await read(instanceId);
        if (!current()) return retired();
        setBoundedCacheEntry(
          lastPeerAvailability,
          instanceId,
          { connection, fetchedAt: now(), ...(snapshot ? { snapshot } : {}) },
          MAX_PEER_LOAD_CACHE_ENTRIES,
        );
        return snapshot ? resolveFactoryAvailability(snapshot, now()) : undefined;
      } catch {
        if (!current()) return retired();
        setBoundedCacheEntry(
          lastPeerAvailability,
          instanceId,
          { connection, fetchedAt: now(), silent: true, snapshot: last?.snapshot },
          MAX_PEER_LOAD_CACHE_ENTRIES,
        );
        return resolveSilent();
      }
    })();
    try {
      return await connection.pending;
    } finally {
      delete connection.pending;
    }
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

  async function lookUpPeerProject(
    peer: FactoryPlacementPeerInfo,
    repositoryKey: string,
    canDispatch: boolean,
  ): Promise<PeerProjectLookup> {
    if (peer.status !== "connected") {
      return { reach: "disconnected", detail: "It is not connected to this machine." };
    }
    const lookup = await resolvePeerProjectCached(peer.instanceId, repositoryKey);
    return lookup.reach === "ready" && !canDispatch
      ? { reach: "denied", detail: "Its owner has not granted this machine permission to start work." }
      : lookup;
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

    const localResources = hostResources(
      await probeLoadCached(local.instanceId, deps.probeLocalLoadStatus),
      now(),
    );
    const localAvailability = deps.readLocalAvailability?.();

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
        reach: "ready",
        enrolled: deps.localEnrolled?.() === true,
        ...(localAvailability ? { availability: resolveFactoryAvailability(localAvailability, now()) } : {}),
        ...(localResources ? { resources: localResources } : {}),
        ...(input.existingOwningInstanceId === local.instanceId ? { ownsExistingThread: true } : {}),
      },
    ];

    const peers = deps.listPlacementPeers();
    const readAvailability = deps.peerAvailabilityFor?.(peers);
    observeConnections(peers);
    const peerCandidates = await Promise.all(
      peers.map(async (peer): Promise<FactoryPlacementCandidateHost | undefined> => {
        if (!peer.instanceId || peer.instanceId === local.instanceId) return undefined;
        const connection = availabilityConnections.get(peer.instanceId);
        const connected = peer.status === "connected";
        const requiresKeyedDispatch = connection?.requiresKeyedDispatch === true;
        const lostKeyedDispatch = requiresKeyedDispatch && !connection.supportsPlans;
        const canDispatch = connected && !lostKeyedDispatch
          && peer.capabilities.includes("turn_control")
          && peer.capabilities.includes("thread_navigation");
        const lookup: PeerProjectLookup = lostKeyedDispatch
          ? { reach: "unsupported", detail: "This machine no longer advertises keyed Factory dispatch." }
          : await lookUpPeerProject(peer, normalizedRepoKey, canDispatch);
        const peerProject = lookup.reach === "ready" ? lookup.project : undefined;
        const [availability, load] = await Promise.all([
          resolvePeerAvailability(
            peer.instanceId,
            lostKeyedDispatch || lookup.reach === "denied" ? undefined : connection,
            readAvailability,
          ),
          peerProject ? probePeerLoadCached(peer.instanceId) : undefined,
        ]);
        const resources = hostResources(load, now());
        const peerMachineLeases = peer.machineId
          ? (byMachine.get(peer.machineId) ?? byInstance.get(peer.instanceId) ?? 0)
          : (byInstance.get(peer.instanceId) ?? 0);
        const cpuCapacity = peerProject
          ? await probeCandidateCpuCapacity({
            instanceId: peer.instanceId,
            isLocal: false,
            machineId: peer.machineId,
            cpuCount: peer.cpuCount,
            machineActiveLeases: peerMachineLeases,
          })
          : { status: "unavailable" as const, freeSlots: 0, sampledAt: now() };

        const status = lastPeerAvailability.get(peer.instanceId);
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
          requiresKeyedDispatch,
          ...(peerProject?.availableBackends ? { availableBackends: peerProject.availableBackends } : {}),
          isOutpost: peer.isOutpost,
          effectiveRole: peer.effectiveRole,
          isContainedOutpost: peer.isContainedOutpost,
          isAlwaysOn: peer.isAlwaysOn,
          isInteractive: peer.isInteractive,
          cpuCapacity,
          activeLeaseCount: byInstance.get(peer.instanceId) ?? 0,
          machineActiveLeaseCount: peerMachineLeases,
          reach: lookup.reach,
          enrolled: status?.connection === connection && !status?.silent && status?.snapshot?.enrolled === true,
          ...(lookup.reach !== "ready" ? { reachDetail: lookup.detail } : {}),
          ...(availability ? { availability } : {}),
          ...(resources ? { resources } : {}),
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
      ...(host.reach ? { reach: host.reach } : {}),
      ...(host.reachDetail ? { reachDetail: host.reachDetail } : {}),
      ...(host.availability ? { availability: host.availability } : {}),
      ...(host.resources ? { resources: host.resources } : {}),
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

  async function releaseCpuCheckout(lease: Pick<FactoryExecutionLease, "machineId" | "cpuCheckoutRequestId">): Promise<void> {
    if (!lease.cpuCheckoutRequestId || !lease.machineId || !deps.factoryCpu) return;
    const resourceId = deps.factoryCpu.resource(lease.machineId);
    if (!resourceId) return;
    await deps.factoryCpu.perform({
      action: "release",
      resourceId,
      requestId: lease.cpuCheckoutRequestId,
    }).catch(() => undefined);
  }

  type SettledDispatch =
    | { kind: "clear" }
    | { kind: "blocked"; detail: string; heldBy: FactoryPlacementHolder }
    | { kind: "started"; intent: FactoryDispatchIntent; threadId: string; worktreePath?: string };

  /** Learns what became of the item's previous remote dispatch before anything else may start. */
  async function settlePreviousDispatch(
    projectKey: string,
    repositoryKey: string,
    issue: FactoryDeliveryLoopIssueInput,
  ): Promise<SettledDispatch> {
    const intent = deps.dispatchIntents?.read(projectKey, issue.id);
    if (!intent || intent.dispatchKey === issue.lastDispatchKey) return { kind: "clear" };
    const workItemKey = factoryDispatchItemKey(issue);
    const movedTo = intent.workMode === "worktree"
      ? deps.workHolders?.placedByOther(repositoryKey, workItemKey)
      : undefined;
    if (movedTo && movedTo.instanceId !== intent.hostInstanceId) {
      // The item was taken from that machine while its answer was outstanding.
      deps.dispatchIntents?.clear(projectKey, issue.id, intent.dispatchKey);
      return { kind: "clear" };
    }
    const host = intent.hostLabel ?? intent.hostInstanceId;
    let detail = `The last dispatch to ${host} was not confirmed. Waiting for that machine to answer.`;
    const silentSince = unconfirmedHosts.get(intent.hostInstanceId);
    if (!intent.settleable || !deps.settleRemoteDispatch) {
      detail = `The last dispatch to ${host} was not confirmed, and its PwrAgent version cannot confirm it. `
        + "Check that machine for a thread, then take the item over from it.";
      // A host that just failed to answer is not asked for every other item, which would hold up the whole tick.
    } else if (silentSince === undefined || !isFresh(silentSince, PEER_FAILURE_CACHE_TTL_MS)) {
      try {
        const answer = await deps.settleRemoteDispatch(intent.hostInstanceId, intent.dispatchKey);
        if (answer.status === "started") {
          return {
            kind: "started",
            intent,
            threadId: buildThreadUrl({
              backend: answer.backend,
              threadId: answer.threadId,
              instanceId: intent.hostInstanceId,
            }),
            ...(answer.worktreePath ? { worktreePath: answer.worktreePath } : {}),
          };
        }
        if (answer.status === "not_started" || (answer.status === "refused" && answer.reason === "key_retired")) {
          if (intent.workMode === "worktree" && !issue.owningThreadId) {
            deps.workHolders?.release(repositoryKey, workItemKey, intent.hostInstanceId);
          }
          deps.dispatchIntents?.clear(projectKey, issue.id, intent.dispatchKey);
          return { kind: "clear" };
        }
        if (answer.status === "in_progress") detail = `${host} is still starting this item.`;
      } catch {
        // No answer means no proof, so the item keeps waiting.
        setBoundedCacheEntry(
          unconfirmedHosts, intent.hostInstanceId, now(), MAX_PEER_LOAD_CACHE_ENTRIES,
        );
      }
    }
    if (issue.placementOverride?.takeoverFromInstanceId === intent.hostInstanceId) {
      deps.dispatchIntents?.clear(projectKey, issue.id, intent.dispatchKey);
      return { kind: "clear" };
    }
    return { kind: "blocked", detail, heldBy: { instanceId: intent.hostInstanceId, label: host } };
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

    if (refinery.authorized) {
      const settled = await settlePreviousDispatch(input.projectKey, repositoryKey, input.issue);
      if (settled.kind === "blocked") {
        return {
          placed: false,
          blockReason: "dispatch_unconfirmed" as const,
          blockDetail: settled.detail,
          heldBy: settled.heldBy,
        };
      }
      if (settled.kind === "started") {
        const { intent, threadId, worktreePath } = settled;
        if (intent.workMode === "worktree") {
          deps.workHolders?.confirm(
            repositoryKey, factoryDispatchItemKey(input.issue), intent.hostInstanceId, refineryEpoch,
          );
        }
        if (intent.action === input.action.action) {
          const peer = deps.listPlacementPeers().find((entry) => entry.instanceId === intent.hostInstanceId);
          return {
            placed: true,
            threadId,
            ...(worktreePath ? { worktreePath } : {}),
            hostLabel: intent.hostLabel ?? peer?.label ?? intent.hostInstanceId,
            hostInstanceId: intent.hostInstanceId,
            ...(intent.machineId ? { machineId: intent.machineId } : {}),
            ...(intent.ownerProjectKey ? { ownerProjectKey: intent.ownerProjectKey } : {}),
            isContainedOutpost: peer?.isContainedOutpost ?? false,
            refineryEpoch,
            dispatchKey: intent.dispatchKey,
          };
        }
        // The item moved on while the reply was lost. What it left behind is saved before the next step
        // starts, because that step replaces the intent and can itself fail.
        return {
          placed: false,
          blockReason: "dispatch_unconfirmed" as const,
          blockDetail: `${intent.hostLabel ?? intent.hostInstanceId} confirmed the previous step. `
            + "This step starts on the next check.",
          dispatchKey: intent.dispatchKey,
          ...(intent.workMode === "worktree"
            ? { recoveredOwningThread: { threadId, ...(worktreePath ? { worktreePath } : {}) } }
            : {}),
        };
      }
    }

    const workItemKey = factoryDispatchItemKey(input.issue);
    const ownsWorkspace = input.workMode === "worktree" && !input.issue.adoptedThread;
    const recorded = refinery.authorized && ownsWorkspace
      ? deps.workHolders?.placedByOther(repositoryKey, workItemKey)
      : undefined;
    const knownHost = input.existingThreadId
      ? factoryThreadHost(input.existingThreadId, input.issue.executionLease) ?? local.instanceId
      : undefined;
    const heldHere = refinery.authorized && ownsWorkspace
      && (recorded?.instanceId ?? knownHost ?? local.instanceId) === local.instanceId
      ? await deps.findHeldThread?.(repositoryKey, workItemKey)
      : undefined;
    // The other coordinator's announcement can have been lost. The thread it started here still counts.
    const placedByOther = recorded
      ?? (heldHere?.coordinatorId && heldHere.coordinatorId !== local.instanceId
        ? { instanceId: local.instanceId, label: local.instanceLabel }
        : undefined);
    // Another coordinator placed the item since this one last did, so its record of the thread is out of date.
    const replacedHere = heldHere && input.existingThreadId
      && (parseThreadUrl(input.existingThreadId)?.threadId ?? input.existingThreadId) !== heldHere.threadId;
    const continues = placedByOther && (placedByOther.instanceId !== knownHost || replacedHere)
      ? placedByOther
      : undefined;
    if (continues) input = { ...input, existingThreadId: undefined, existingWorktreePath: undefined };

    const existingParsed = input.existingThreadId ? parseThreadUrl(input.existingThreadId) : undefined;
    const existingOwningInstanceId = continues?.instanceId
      ?? knownHost;

    const candidates = await discoverCandidates({
      projectKey: input.projectKey,
      repositoryKey,
      existingOwningInstanceId,
    });

    const projectMembers = deps.projectMembers?.(repositoryKey);
    const selection = selectFactoryPlacementHost({
      repositoryKey,
      ...(projectMembers ? { projectMembers } : {}),
      refineryAuthorized: refinery.authorized,
      refineryDetail: refinery.detail,
      issue: input.issue,
      localPolicy: config?.placement ?? input.policy?.placement,
      repoPolicy: input.policy?.repoPlacement,
      ownerLogins: config?.ownerLogins ?? [],
      candidates,
      ...(existingOwningInstanceId ? { existingThreadHostInstanceId: existingOwningInstanceId } : {}),
      holdForExistingThread: Boolean(input.existingThreadId ?? continues),
    });

    if (!selection.ok) {
      return {
        placed: false,
        blockReason: selection.blockReason,
        blockDetail: selection.detail,
        explanations: selection.explanations,
        ...(selection.blockReason === "owning_host_unavailable" && existingOwningInstanceId
          ? {
            heldBy: {
              instanceId: existingOwningInstanceId,
              label: candidates.find((host) => host.instanceId === existingOwningInstanceId)?.instanceLabel
                ?? continues?.label
                ?? existingOwningInstanceId,
            },
          }
          : {}),
      };
    }

    const chosen = selection.host;
    if (continues && chosen.isLocal && continues.instanceId === chosen.instanceId && heldHere) {
      const threadId = buildThreadUrl({ backend: heldHere.backend, threadId: heldHere.threadId });
      if (heldHere.action === input.action.action) {
        // The other coordinator already started this step here. Its thread is the answer.
        deps.workHolders?.confirm(repositoryKey, workItemKey, chosen.instanceId, refineryEpoch);
        return {
          placed: true,
          threadId,
          ...(heldHere.worktreePath ? { worktreePath: heldHere.worktreePath } : {}),
          hostLabel: chosen.instanceLabel,
          hostInstanceId: chosen.instanceId,
          ...(chosen.machineId ? { machineId: chosen.machineId } : {}),
          ownerProjectKey: chosen.ownerProjectKey,
          isContainedOutpost: chosen.isContainedOutpost,
          refineryEpoch,
          explanations: selection.explanations,
          reusedOwningThread: true,
        };
      }
      input = {
        ...input,
        existingThreadId: threadId,
        ...(heldHere.worktreePath ? { existingWorktreePath: heldHere.worktreePath } : {}),
      };
    }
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

    const releaseReservation = () => releaseCpuCheckout({
      machineId: chosen.machineId,
      cpuCheckoutRequestId: cpuReservation.requestId,
    });
    const dispatchKey = deps.createDispatchKey?.() ?? randomUUID();
    let intentSaved = false;
    const claimItem = (): void => {
      if (!ownsWorkspace) return;
      deps.workHolders?.claim({
        repositoryKey,
        workItemKey,
        holderInstanceId: chosen.instanceId,
        holderLabel: chosen.instanceLabel,
        refineryEpoch,
      });
    };
    const confirmItem = (): void => {
      if (ownsWorkspace) deps.workHolders?.confirm(repositoryKey, workItemKey, chosen.instanceId, refineryEpoch);
    };
    try {
      const keyed = !chosen.isLocal && Boolean(deps.settleRemoteDispatch)
        && deps.listPlacementPeers().some((peer) => (
          peer.instanceId === chosen.instanceId && peer.status === "connected"
          && peer.capabilities.includes(FACTORY_FEDERATION_V3_CAPABILITY)
        ));
      // A cached enrollment can outlive the directory that proved v3 support.
      if (!chosen.isLocal && (chosen.requiresKeyedDispatch || chosen.enrolled) && !keyed) {
        await releaseReservation();
        return {
          placed: false,
          blockReason: "hosts_not_accepting_work" as const,
          blockDetail: `${chosen.instanceLabel} lost Factory support during placement. Rediscover the host before dispatch.`,
          explanations: selection.explanations,
        };
      }
      input.reserveDispatch?.();
      if (chosen.isLocal) {
        claimItem();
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
        confirmItem();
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
          explanations: selection.explanations,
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
        dispatchKey,
        keyed,
        repositoryKey,
        refineryEpoch,
        requiresContainment: selection.requirement.requiredContainedOutpost,
        ignoreSoftAvailability: input.issue.placementOverride?.ignoreSoftAvailability === true,
        beforeEffect: () => {
          if (!deps.dispatchIntents || intentSaved) return;
          deps.dispatchIntents.save({
            projectKey: input.projectKey,
            issueId: input.issue.id,
            dispatchKey,
            action: input.action.action,
            workMode: input.workMode,
            hostInstanceId: chosen.instanceId,
            hostLabel: chosen.instanceLabel,
            ...(chosen.machineId ? { machineId: chosen.machineId } : {}),
            ownerProjectKey: chosen.ownerProjectKey,
            refineryEpoch,
            settleable: keyed,
            createdAt: now(),
          });
          intentSaved = true;
          claimItem();
        },
      });
      const parsedReturned = parseThreadUrl(remoteResult.threadId);
      const canonicalThreadRef = parsedReturned?.instanceId === chosen.instanceId
        ? remoteResult.threadId
        : buildThreadUrl({
          backend: parsedReturned?.backend ?? "codex",
          threadId: parsedReturned?.threadId ?? remoteResult.threadId,
          instanceId: chosen.instanceId,
        });
      confirmItem();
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
        explanations: selection.explanations,
        dispatchKey,
        ...(remoteResult.reusedOwningThread !== undefined
          ? { reusedOwningThread: remoteResult.reusedOwningThread }
          : {}),
      };
    } catch (error) {
      await releaseReservation();
      if (intentSaved && !factoryDispatchNeverRan(error)) {
        return {
          placed: false,
          blockReason: "dispatch_unconfirmed" as const,
          blockDetail: `${chosen.instanceLabel} did not confirm the dispatch: ${
            error instanceof Error ? error.message : String(error)
          }`,
          explanations: selection.explanations,
          heldBy: { instanceId: chosen.instanceId, label: chosen.instanceLabel },
        };
      }
      if (intentSaved) {
        // A read-only step never placed the item, and an item with a thread stays where that thread is.
        if (ownsWorkspace && !input.existingThreadId && !input.issue.owningThreadId) {
          deps.workHolders?.release(repositoryKey, workItemKey, chosen.instanceId);
        }
        deps.dispatchIntents?.clear(input.projectKey, input.issue.id, dispatchKey);
      }
      if (error instanceof FactoryDispatchRefusedError && error.reason !== "start_failed") {
        return {
          placed: false,
          blockReason: REFUSAL_BLOCK_REASON[error.reason],
          blockDetail: `${chosen.instanceLabel} declined the work: ${error.message}`,
          explanations: selection.explanations,
        };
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
