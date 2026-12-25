import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  SetupProposal,
  SetupProposalDecideResponse,
  SetupProposalDecision,
  SetupProposalDecisionInput,
  SetupProposalListResponse,
} from "@pwragent/shared/setup-proposal";

export type FederatedSetupPeer = {
  target: FederationRemoteTarget;
  label: string;
  canDecide: boolean;
};

export type FederatedSetupProposalsDependencies = {
  /** Local owner's setup proposals, or undefined when local setup is unavailable. */
  localList: () => Promise<SetupProposalListResponse | undefined>;
  /** Decide a local setup proposal on this owner. */
  localDecide: (decision: SetupProposalDecision) => Promise<SetupProposalDecideResponse>;
  /** Read a connected peer's setup proposals. */
  remoteList: (target: FederationRemoteTarget) => Promise<SetupProposalListResponse>;
  /** Decide a setup proposal on its remote owning instance. */
  remoteDecide: (target: FederationRemoteTarget, decision: SetupProposalDecision) => Promise<SetupProposalDecideResponse>;
  /** Connected peers that share their setup proposals. */
  peers: () => FederatedSetupPeer[];
  /** Subscribe to `setup_proposals` updates for exactly these connected peers. */
  watch: (instanceIds: string[]) => void;
  /** Notify operator windows interested in `ownerInstanceId` (undefined = local owner) to re-read. */
  changed: (ownerInstanceId?: string) => void;
  now?: () => number;
  warn?: (message: string, fields: Record<string, unknown>) => void;
};

type PeerState = {
  peer: FederatedSetupPeer;
  proposals: SetupProposal[];
  /** Owner clock reading from the latest applied reply. */
  ownerNowAtRead: number;
  /** Local wall-clock instant when the latest applied reply arrived. */
  receivedAt: number;
  /** Whether at least one snapshot has been read since this peer connected. */
  loaded: boolean;
  reading?: Promise<void>;
  stale: boolean;
  signature: string;
  sent: number;
  applied: number;
};

function stripFederationTarget(input: SetupProposalDecisionInput): SetupProposalDecision {
  const { federationTarget: _target, ...decision } = input;
  return decision;
}

const LIFECYCLE_RANK: Record<SetupProposal["status"], number> = {
  pending: 0,
  blocked: 0,
  applying: 1,
  stale: 2,
  expired: 2,
  failed: 2,
  partial: 3,
  denied: 3,
  applied: 4,
};

function isFresherSetupProposal(candidate: SetupProposal, existing: SetupProposal | undefined): boolean {
  if (!existing) return true;
  if (candidate.version !== existing.version) return candidate.version > existing.version;
  const candidateRank = LIFECYCLE_RANK[candidate.status];
  const existingRank = LIFECYCLE_RANK[existing.status];
  if (candidateRank !== existingRank) return candidateRank > existingRank;
  if ((candidate.readbackAt ?? -1) !== (existing.readbackAt ?? -1)) {
    return (candidate.readbackAt ?? -1) > (existing.readbackAt ?? -1);
  }
  if ((candidate.closedAt ?? -1) !== (existing.closedAt ?? -1)) {
    return (candidate.closedAt ?? -1) > (existing.closedAt ?? -1);
  }
  if (candidate.agent && !existing.agent) return true;
  return candidate.approvedGrants.length > existing.approvedGrants.length;
}

function snapshotSignature(items: readonly SetupProposal[]): string {
  return JSON.stringify(items.map(({ ownerNow: _ownerNow, ...stable }) => stable));
}

function stampRemoteProposal(
  proposal: SetupProposal,
  peer: FederatedSetupPeer,
  ownerNow: number,
): SetupProposal {
  return {
    ...proposal,
    federationTarget: peer.target,
    ownerLabel: peer.label,
    ownerNow,
  };
}

function stampLocalProposal(proposal: SetupProposal, ownerNow: number): SetupProposal {
  const { federationTarget: _target, ...rest } = proposal;
  return {
    ...rest,
    ownerLabel: rest.ownerLabel?.trim() || rest.plan.instanceLabel?.trim() || rest.plan.instanceId,
    ownerNow,
  };
}

/**
 * Viewer-side coordinator for Setup Proposals across this owner and its
 * connected, authorized Federation peers.
 *
 * - A Federation viewer window fronting peer P sees and decides only peer P's
 *   proposals (enforced via `windowTarget`, never trusting the renderer).
 * - A local main/All-Machines/Automations window sees local proposals plus
 *   every connected peer's proposals, and routes decisions to the proposal's
 *   owning instance.
 * - Replies are sequenced per peer (with version/lifecycle freshness guards) so
 *   an older in-flight list can never overwrite a newer decision result.
 * - Per-peer owner clock anchoring (`ownerNowAtRead + max(0, now - receivedAt)`)
 *   keeps remaining time and expiry transitions aligned with the owning
 *   instance's clock even across multi-day skew or backward viewer NTP jumps.
 */
export class FederatedSetupProposals {
  private readonly owners = new Map<string, PeerState>();
  private readonly now: () => number;
  private watchedKey = "";

  constructor(private readonly deps: FederatedSetupProposalsDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Synchronize tracked peers with currently connected authorized peers. */
  syncPeers(): void {
    const peers = this.deps.peers();
    const connected = new Set(peers.map((peer) => peer.target.instanceId));
    const changedOwners: string[] = [];
    for (const [instanceId, state] of this.owners) {
      if (connected.has(instanceId)) continue;
      this.owners.delete(instanceId);
      if (state.proposals.length > 0) changedOwners.push(instanceId);
    }
    const added: string[] = [];
    for (const peer of peers) {
      const existing = this.owners.get(peer.target.instanceId);
      if (existing) {
        if (existing.peer.label !== peer.label) {
          existing.proposals = existing.proposals.map((item) => ({ ...item, ownerLabel: peer.label }));
          existing.signature = snapshotSignature(existing.proposals);
          if (existing.proposals.length > 0) changedOwners.push(peer.target.instanceId);
        }
        existing.peer = peer;
        continue;
      }
      const now = this.now();
      this.owners.set(peer.target.instanceId, {
        peer,
        proposals: [],
        ownerNowAtRead: now,
        receivedAt: now,
        loaded: false,
        stale: false,
        signature: "",
        sent: 0,
        applied: 0,
      });
      added.push(peer.target.instanceId);
    }
    const sortedConnected = [...connected].sort();
    const nextWatchedKey = sortedConnected.join("\0");
    if (nextWatchedKey !== this.watchedKey) {
      this.watchedKey = nextWatchedKey;
      this.deps.watch(sortedConnected);
    }
    for (const instanceId of changedOwners) this.deps.changed(instanceId);
    for (const instanceId of added) void this.refresh(instanceId);
  }

  /** Refresh a peer when it publishes `setupProposals/updated` or its stream resets. */
  onRemoteEvent(event: AgentEvent): void {
    const target = event.federationTarget;
    if (target?.scope !== "remote") return;
    const method = event.notification.method;
    if (method === "federation/eventStream/changed") {
      if ((event.notification.params as { navigationContinuous?: boolean }).navigationContinuous) return;
    } else if (method !== "setupProposals/updated") {
      return;
    }
    if (this.owners.has(target.instanceId)) void this.refresh(target.instanceId);
  }

  /** Read one peer's setup proposals; coalesces concurrent reads into at most one follow-up. */
  async refresh(instanceId: string): Promise<void> {
    const owner = this.owners.get(instanceId);
    if (!owner) return;
    if (owner.reading) {
      owner.stale = true;
      return await owner.reading;
    }
    owner.reading = (async () => {
      do {
        owner.stale = false;
        await this.read(owner);
      } while (owner.stale && this.owners.get(instanceId) === owner);
    })().finally(() => {
      owner.reading = undefined;
    });
    return await owner.reading;
  }

  /** List proposals visible to one window (`windowTarget` is set for single-peer viewer windows). */
  async list(windowTarget: FederationRemoteTarget | undefined): Promise<SetupProposal[]> {
    if (windowTarget) {
      let owner = this.owners.get(windowTarget.instanceId);
      while (owner && !owner.loaded) {
        if (owner.reading) await owner.reading;
        else await this.refresh(windowTarget.instanceId);
        const next = this.owners.get(windowTarget.instanceId);
        if (!next || next === owner) {
          owner = next;
          break;
        }
        owner = next;
      }
      if (!owner) return [];
      return this.projectedPeerProposals(owner);
    }
    const localResponse = await this.deps.localList().catch((error: unknown) => {
      if (this.owners.size === 0) throw error;
      this.deps.warn?.("local setup proposals unavailable while peers are connected", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    });
    const localItems = localResponse
      ? localResponse.proposals.map((item) => stampLocalProposal(item, localResponse.ownerNow))
      : [];
    const peerItems: SetupProposal[] = [];
    for (const owner of this.owners.values()) {
      if (!owner.loaded && !owner.reading) void this.refresh(owner.peer.target.instanceId);
      peerItems.push(...this.projectedPeerProposals(owner));
    }
    return [...localItems, ...peerItems].sort((left, right) => right.createdAt - left.createdAt);
  }

  /** Route a decision to the proposal's owning instance, enforcing window scoping and authorization. */
  async decide(
    input: SetupProposalDecisionInput,
    windowTarget: FederationRemoteTarget | undefined,
  ): Promise<SetupProposal> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid setup proposal decision.");
    }
    const target = input.federationTarget ?? windowTarget;
    if (windowTarget && target?.instanceId !== windowTarget.instanceId) {
      throw new Error("That setup proposal belongs to another machine.");
    }
    const decision = stripFederationTarget(input);
    if (!target) {
      const result = await this.deps.localDecide(decision);
      return stampLocalProposal(result.proposal, result.ownerNow);
    }
    const owner = this.owners.get(target.instanceId);
    if (!owner) {
      throw new Error("That machine is disconnected. Reconnect to review or decide this proposal.");
    }
    if (!owner.peer.canDecide) {
      throw new Error(`${owner.peer.label} does not allow this machine to decide its Setup Proposals.`);
    }
    const seq = ++owner.sent;
    let reply: SetupProposalDecideResponse;
    try {
      reply = await this.deps.remoteDecide(owner.peer.target, decision);
    } catch (error) {
      if (this.owners.get(target.instanceId) === owner) {
        await this.refresh(target.instanceId).catch(() => undefined);
      }
      throw error;
    }
    const receivedAt = this.now();
    const stamped = stampRemoteProposal(reply.proposal, owner.peer, reply.ownerNow);
    if (this.owners.get(target.instanceId) === owner) {
      const existingIndex = owner.proposals.findIndex((item) => item.id === stamped.id);
      const existing = existingIndex >= 0 ? owner.proposals[existingIndex] : undefined;
      if (seq > owner.applied || isFresherSetupProposal(stamped, existing)) {
        if (seq > owner.applied || reply.ownerNow >= owner.ownerNowAtRead) {
          owner.ownerNowAtRead = reply.ownerNow;
          owner.receivedAt = receivedAt;
        }
        const next = existingIndex >= 0
          ? owner.proposals.map((item, idx) => idx === existingIndex ? stamped : item)
          : [stamped, ...owner.proposals];
        owner.proposals = next;
        owner.loaded = true;
        // Advance applied past any read that started before this decision committed so an
        // in-flight pre-decide remoteList cannot regress owner.proposals when it finishes.
        owner.applied = ++owner.sent;
        const signature = snapshotSignature(next);
        if (signature !== owner.signature) {
          owner.signature = signature;
          this.deps.changed(target.instanceId);
        }
      }
    }
    // Re-read after a decision to catch any related state changes (e.g., sibling open proposals).
    void this.refresh(target.instanceId);
    return stamped;
  }

  private projectedPeerProposals(owner: PeerState): SetupProposal[] {
    const projectedOwnerNow = Math.round(owner.ownerNowAtRead + Math.max(0, this.now() - owner.receivedAt));
    return owner.proposals.map((item) => stampRemoteProposal(item, owner.peer, projectedOwnerNow));
  }

  private async read(owner: PeerState): Promise<void> {
    const seq = ++owner.sent;
    let reply: SetupProposalListResponse;
    try {
      reply = await this.deps.remoteList(owner.peer.target);
    } catch (error) {
      this.deps.warn?.("peer setup proposals unavailable", {
        instanceId: owner.peer.target.instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const receivedAt = this.now();
    if (seq <= owner.applied || this.owners.get(owner.peer.target.instanceId) !== owner) return;
    owner.applied = seq;
    owner.loaded = true;
    owner.ownerNowAtRead = reply.ownerNow;
    owner.receivedAt = receivedAt;
    const stamped = reply.proposals.map((item) => stampRemoteProposal(item, owner.peer, reply.ownerNow));
    const signature = snapshotSignature(stamped);
    const changed = signature !== owner.signature;
    owner.signature = signature;
    owner.proposals = stamped;
    if (changed) this.deps.changed(owner.peer.target.instanceId);
  }
}
