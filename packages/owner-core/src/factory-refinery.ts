import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import type {
  FactoryRefineryAssignment,
  FactoryRefineryAuthorityDecision,
  FactoryRefineryMode,
} from "@pwragent/shared/factory-refinery";

const REFINERY_MODE_FAIL_CLOSED_RANK: Record<FactoryRefineryMode, number> = {
  auto: 0,
  pinned: 1,
  disabled: 2,
};

export interface FactoryRefineryPeerObservation {
  instanceId: string;
  instanceLabel: string;
  status: FederationConnectionState;
  supportsFactoryV2: boolean;
  /**
   * Whether this peer hosts a local checkout of the repository:
   * - `"yes"`: confirmed via `listFactoryPeerProjects` or peer policy read.
   * - `"no"`: confirmed absent on this peer (does not participate or block auto-election).
   * - `"unknown"`: peer is offline or legacy and repo membership could not be confirmed.
   */
  hasRepository: "yes" | "no" | "unknown";
  refineryEligible: boolean;
  isAlwaysOn?: boolean;
  observedAssignment?: FactoryRefineryAssignment;
}

export interface EvaluateFactoryRefineryAuthorityInput {
  repositoryKey: string;
  localInstanceId: string;
  localInstanceLabel: string;
  localEligible: boolean;
  localIsAlwaysOn?: boolean;
  localAssignment?: FactoryRefineryAssignment;
  peers: readonly FactoryRefineryPeerObservation[];
}

export interface FactoryRefineryElectionCandidate {
  instanceId: string;
  instanceLabel: string;
  isAlwaysOn: boolean;
}

/**
 * Deterministic total order over `FactoryRefineryAssignment` records.
 * Returns `> 0` when `left` dominates `right`, `< 0` when `right` dominates
 * `left`, and `0` when the records are equivalent.
 *
 * Precedence:
 * 1. Higher `epoch`
 * 2. Newer `updatedAt`
 * 3. Fail-closed mode rank (`disabled` > `pinned` > `auto`)
 * 4. Lexicographically smaller `updatedByInstanceId`
 * 5. Lexicographically smaller `hostInstanceId`
 */
export function compareFactoryRefineryAssignments(
  left: FactoryRefineryAssignment,
  right: FactoryRefineryAssignment,
): number {
  if (left.epoch !== right.epoch) {
    return left.epoch - right.epoch;
  }
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt - right.updatedAt;
  }
  const modeDiff = REFINERY_MODE_FAIL_CLOSED_RANK[left.mode] - REFINERY_MODE_FAIL_CLOSED_RANK[right.mode];
  if (modeDiff !== 0) {
    return modeDiff;
  }
  const leftAuthor = left.updatedByInstanceId ?? "";
  const rightAuthor = right.updatedByInstanceId ?? "";
  if (leftAuthor !== rightAuthor) {
    return leftAuthor < rightAuthor ? 1 : -1;
  }
  const leftHost = left.hostInstanceId ?? "";
  const rightHost = right.hostInstanceId ?? "";
  if (leftHost !== rightHost) {
    return leftHost < rightHost ? 1 : -1;
  }
  return 0;
}

/**
 * Joins two `FactoryRefineryAssignment` records for the same repository using a
 * commutative, associative, idempotent fencing-epoch semilattice.
 */
export function reconcileFactoryRefineryAssignment(
  current: FactoryRefineryAssignment | undefined,
  incoming: FactoryRefineryAssignment,
): { assignment: FactoryRefineryAssignment; changed: boolean } {
  const normalizedRepo = normalizeCanonicalRepositoryKey(incoming.repositoryKey);
  const normalizedIncoming: FactoryRefineryAssignment = {
    repositoryKey: normalizedRepo ?? incoming.repositoryKey.toLowerCase(),
    mode: incoming.mode,
    epoch: incoming.epoch,
    updatedAt: incoming.updatedAt,
    ...(incoming.mode === "pinned" && incoming.hostInstanceId
      ? { hostInstanceId: incoming.hostInstanceId }
      : {}),
    ...(incoming.mode === "pinned" && incoming.hostLabel
      ? { hostLabel: incoming.hostLabel }
      : {}),
    ...(incoming.updatedByInstanceId ? { updatedByInstanceId: incoming.updatedByInstanceId } : {}),
  };
  if (!current) {
    return { assignment: normalizedIncoming, changed: true };
  }
  if (compareFactoryRefineryAssignments(normalizedIncoming, current) > 0) {
    return { assignment: normalizedIncoming, changed: true };
  }
  return { assignment: current, changed: false };
}

/** Joins any list of observed assignments for one repository into a single canonical winner. */
export function resolveHighestFactoryRefineryAssignment(
  assignments: readonly (FactoryRefineryAssignment | undefined)[],
): FactoryRefineryAssignment | undefined {
  let winner: FactoryRefineryAssignment | undefined;
  for (const candidate of assignments) {
    if (!candidate) continue;
    winner = reconcileFactoryRefineryAssignment(winner, candidate).assignment;
  }
  return winner;
}

/** Computes the next strictly monotonic fencing epoch above all known observations. */
export function nextFactoryRefineryEpoch(
  knownAssignments: readonly (FactoryRefineryAssignment | undefined)[],
): number {
  let maxEpoch = 0;
  for (const entry of knownAssignments) {
    if (entry && Number.isSafeInteger(entry.epoch) && entry.epoch > maxEpoch) {
      maxEpoch = entry.epoch;
    }
  }
  return maxEpoch + 1;
}

/**
 * Deterministic total order over eligible auto-election candidates:
 * always-on hosts (e.g., headless Outpost) take precedence over interactive
 * desktops, then lexicographically smallest `instanceId` wins.
 */
export function compareRefineryElectionCandidates(
  left: FactoryRefineryElectionCandidate,
  right: FactoryRefineryElectionCandidate,
): number {
  if (left.isAlwaysOn !== right.isAlwaysOn) {
    return left.isAlwaysOn ? -1 : 1;
  }
  if (left.instanceId !== right.instanceId) {
    return left.instanceId < right.instanceId ? -1 : 1;
  }
  return 0;
}

/**
 * Plans a two-phase demote-first handoff when changing Refinery host across
 * connected Federation peers: all non-target peers are synced (demoted) before
 * the newly designated host is promoted, eliminating overlap windows.
 */
export function planFactoryRefineryHandoffOrder(params: {
  targetHostInstanceId?: string;
  connectedPeerIds: readonly string[];
}): { demoteFirst: string[]; promoteLast: string[] } {
  const uniquePeers = [...new Set(params.connectedPeerIds)].sort();
  if (!params.targetHostInstanceId) {
    return { demoteFirst: uniquePeers, promoteLast: [] };
  }
  const demoteFirst: string[] = [];
  const promoteLast: string[] = [];
  for (const peerId of uniquePeers) {
    if (peerId === params.targetHostInstanceId) {
      promoteLast.push(peerId);
    } else {
      demoteFirst.push(peerId);
    }
  }
  return { demoteFirst, promoteLast };
}

/**
 * Evaluates whether THIS instance holds singleton per-repo Refinery authority
 * for `repositoryKey` (governing autonomous merging, client auto-merge,
 * unowned-PR triage, and repo-level intake).
 *
 * Safety invariant (No Multi-Master Split-Brain):
 * - `"disabled"` -> 0 hosts authorized.
 * - `"pinned"` to `H` at epoch `E` -> at most 1 host (`H`) authorized.
 * - `"auto"` -> authorized strictly when THIS host is eligible, EVERY known or
 *   potential repo peer is connected and supports `factory_federation_v2`, and
 *   THIS host is the unique minimum under `(isAlwaysOn DESC, instanceId ASC)`.
 *   Under any network partition or unconfirmed offline peer, `"auto"` fails
 *   closed to `"standby"` instead of risking split-brain merges.
 */
export function evaluateFactoryRefineryAuthority(
  input: EvaluateFactoryRefineryAuthorityInput,
): FactoryRefineryAuthorityDecision {
  const repositoryKey = normalizeCanonicalRepositoryKey(input.repositoryKey)
    ?? input.repositoryKey.toLowerCase();

  const peerById = new Map<string, FactoryRefineryPeerObservation>();
  for (const peer of input.peers) {
    if (!peer.instanceId || peer.instanceId === input.localInstanceId) continue;
    peerById.set(peer.instanceId, peer);
  }
  const dedupedPeers = [...peerById.values()];

  const effectiveAssignment = resolveHighestFactoryRefineryAssignment([
    input.localAssignment,
    ...dedupedPeers.map((peer) => peer.observedAssignment),
  ]);

  const mode: FactoryRefineryMode = effectiveAssignment?.mode ?? "auto";
  const epoch = effectiveAssignment?.epoch ?? 0;

  if (mode === "disabled") {
    return {
      repositoryKey,
      authorized: false,
      role: "disabled",
      reason: "refinery_disabled",
      mode,
      epoch,
      detail: "Refinery is disabled for this repository. Autonomous merges and unowned-PR triage will not run.",
    };
  }

  if (mode === "pinned") {
    const targetId = effectiveAssignment?.hostInstanceId;
    const targetPeer = targetId ? peerById.get(targetId) : undefined;
    const targetLabel = targetId === input.localInstanceId
      ? input.localInstanceLabel
      : (targetPeer?.instanceLabel ?? effectiveAssignment?.hostLabel ?? targetId);

    if (!targetId) {
      return {
        repositoryKey,
        authorized: false,
        role: "standby",
        reason: "pinned_remote",
        mode,
        epoch,
        detail: "Pinned Refinery assignment is missing a host ID; failing closed.",
      };
    }

    if (targetId === input.localInstanceId) {
      if (!input.localEligible) {
        return {
          repositoryKey,
          authorized: false,
          role: "standby",
          reason: "local_ineligible",
          mode,
          epoch,
          activeHostInstanceId: targetId,
          activeHostLabel: targetLabel,
          detail: `${input.localInstanceLabel} is pinned as Refinery but cannot run (no local checkout, lease, or GitHub access).`,
        };
      }
      return {
        repositoryKey,
        authorized: true,
        role: "primary",
        reason: "pinned_local",
        mode,
        epoch,
        activeHostInstanceId: input.localInstanceId,
        activeHostLabel: input.localInstanceLabel,
        detail: `${input.localInstanceLabel} is the pinned Refinery host for this repository.`,
      };
    }

    const offlineSuffix = targetPeer && targetPeer.status !== "connected" ? " (offline)" : "";
    return {
      repositoryKey,
      authorized: false,
      role: "standby",
      reason: "pinned_remote",
      mode,
      epoch,
      activeHostInstanceId: targetId,
      activeHostLabel: targetLabel,
      detail: `Refinery is pinned to ${targetLabel}${offlineSuffix}. This host is in standby.`,
    };
  }

  // mode === "auto"
  const participatingPeers = dedupedPeers.filter((peer) => peer.hasRepository !== "no");

  if (!input.localEligible) {
    const connectedEligiblePeers = participatingPeers
      .filter((peer) => peer.status === "connected" && peer.supportsFactoryV2 && peer.refineryEligible)
      .map((peer) => ({
        instanceId: peer.instanceId,
        instanceLabel: peer.instanceLabel,
        isAlwaysOn: Boolean(peer.isAlwaysOn),
      }))
      .sort(compareRefineryElectionCandidates);
    const allConnected = participatingPeers.every((peer) => peer.status === "connected" && peer.supportsFactoryV2);
    const active = allConnected ? connectedEligiblePeers[0] : undefined;
    return {
      repositoryKey,
      authorized: false,
      role: "standby",
      reason: "local_ineligible",
      mode,
      epoch,
      ...(active ? { activeHostInstanceId: active.instanceId, activeHostLabel: active.instanceLabel } : {}),
      detail: active
        ? `${active.instanceLabel} holds auto-elected Refinery authority (this host has no eligible local checkout).`
        : "This host is not eligible to run Refinery for this repository.",
    };
  }

  if (participatingPeers.length === 0) {
    return {
      repositoryKey,
      authorized: true,
      role: "primary",
      reason: "standalone_local",
      mode,
      epoch,
      activeHostInstanceId: input.localInstanceId,
      activeHostLabel: input.localInstanceLabel,
      detail: `${input.localInstanceLabel} holds Refinery authority (no other peer hosts this repository).`,
    };
  }

  const unconfirmedPeers = participatingPeers.filter(
    (peer) => peer.status !== "connected" || !peer.supportsFactoryV2,
  );
  if (unconfirmedPeers.length > 0) {
    const names = unconfirmedPeers.map((peer) => peer.instanceLabel).slice(0, 2).join(", ");
    const suffix = unconfirmedPeers.length > 2 ? ` +${unconfirmedPeers.length - 2} more` : "";
    return {
      repositoryKey,
      authorized: false,
      role: "standby",
      reason: "peer_offline_in_auto",
      mode,
      epoch,
      detail: `Auto-election paused because ${names}${suffix} cannot confirm Refinery state. Pin a Refinery host to run while peers are offline.`,
    };
  }

  const candidates: FactoryRefineryElectionCandidate[] = [
    {
      instanceId: input.localInstanceId,
      instanceLabel: input.localInstanceLabel,
      isAlwaysOn: Boolean(input.localIsAlwaysOn),
    },
    ...participatingPeers
      .filter((peer) => peer.refineryEligible)
      .map((peer) => ({
        instanceId: peer.instanceId,
        instanceLabel: peer.instanceLabel,
        isAlwaysOn: Boolean(peer.isAlwaysOn),
      })),
  ].sort(compareRefineryElectionCandidates);

  const winner = candidates[0]!;
  if (winner.instanceId === input.localInstanceId) {
    return {
      repositoryKey,
      authorized: true,
      role: "primary",
      reason: "elected_auto",
      mode,
      epoch,
      activeHostInstanceId: input.localInstanceId,
      activeHostLabel: input.localInstanceLabel,
      detail: `${input.localInstanceLabel} is the auto-elected Refinery host (${candidates.length} eligible hosts connected).`,
    };
  }

  return {
    repositoryKey,
    authorized: false,
    role: "standby",
    reason: "elected_remote",
    mode,
    epoch,
    activeHostInstanceId: winner.instanceId,
    activeHostLabel: winner.instanceLabel,
    detail: `${winner.instanceLabel} is the auto-elected Refinery host. This host is in standby.`,
  };
}
