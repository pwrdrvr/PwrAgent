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
  /** Notify this machine's operator windows to re-read setup proposals. */
  changed: () => void;
  now?: () => number;
  warn?: (message: string, fields: Record<string, unknown>) => void;
};

type PeerState = {
  peer: FederatedSetupPeer;
  proposals: SetupProposal[];
  /** `ownerNow - localReceivedAt` from the latest applied reply. */
  clockOffsetMs: number;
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

function snapshotSignature(items: readonly SetupProposal[]): string {
  return items
    .map((item) => [
      item.id,
      item.version,
      item.status,
      item.expiresAt,
      item.closedAt ?? "",
      item.readbackAt ?? "",
      item.approvedGrants.join(","),
      item.ownerLabel ?? "",
      item.selfApprovalRefused ? "1" : "0",
      item.deliveryFailed ? "1" : "0",
      item.deliveryUncertain ? "1" : "0",
      item.bootstrapUncertain ? "1" : "0",
      item.reason ?? "",
    ].join(":"))
    .join("|");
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
 * - Replies are sequenced per peer so an older in-flight list can never
 *   overwrite a newer decision result.
 * - Per-peer clock offset (`ownerNow - localReceivedAt`) keeps remaining time
 *   and expiry transitions aligned with the owning instance's clock.
 */
export class FederatedSetupProposals {
  private readonly owners = new Map<string, PeerState>();
  private readonly now: () => number;

  constructor(private readonly deps: FederatedSetupProposalsDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Synchronize tracked peers with currently connected authorized peers. */
  syncPeers(): void {
    const peers = this.deps.peers();
    const connected = new Set(peers.map((peer) => peer.target.instanceId));
    let dropped = false;
    let renamed = false;
    for (const [instanceId, state] of this.owners) {
      if (connected.has(instanceId)) continue;
      this.owners.delete(instanceId);
      dropped ||= state.proposals.length > 0;
    }
    const added: string[] = [];
    for (const peer of peers) {
      const existing = this.owners.get(peer.target.instanceId);
      if (existing) {
        if (existing.peer.label !== peer.label) {
          existing.proposals = existing.proposals.map((item) => ({ ...item, ownerLabel: peer.label }));
          existing.signature = snapshotSignature(existing.proposals);
          renamed ||= existing.proposals.length > 0;
        }
        existing.peer = peer;
        continue;
      }
      this.owners.set(peer.target.instanceId, {
        peer,
        proposals: [],
        clockOffsetMs: 0,
        loaded: false,
        stale: false,
        signature: "",
        sent: 0,
        applied: 0,
      });
      added.push(peer.target.instanceId);
    }
    this.deps.watch([...connected]);
    if (dropped || renamed) this.deps.changed();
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
      const owner = this.owners.get(windowTarget.instanceId);
      if (!owner) return [];
      if (!owner.loaded) await this.refresh(windowTarget.instanceId);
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
    const reply = await this.deps.remoteDecide(owner.peer.target, decision);
    const receivedAt = this.now();
    const stamped = stampRemoteProposal(reply.proposal, owner.peer, reply.ownerNow);
    if (seq > owner.applied && this.owners.get(target.instanceId) === owner) {
      owner.clockOffsetMs = reply.ownerNow - receivedAt;
      const existingIndex = owner.proposals.findIndex((item) => item.id === stamped.id);
      const next = existingIndex >= 0
        ? owner.proposals.map((item, idx) => idx === existingIndex ? stamped : item)
        : [stamped, ...owner.proposals];
      owner.proposals = next;
      owner.loaded = true;
      owner.applied = seq;
      const signature = snapshotSignature(next);
      if (signature !== owner.signature) {
        owner.signature = signature;
        this.deps.changed();
      }
    }
    // Re-read after a decision to catch any related state changes (e.g., sibling open proposals).
    void this.refresh(target.instanceId);
    return stamped;
  }

  private projectedPeerProposals(owner: PeerState): SetupProposal[] {
    const projectedOwnerNow = Math.round(this.now() + owner.clockOffsetMs);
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
    owner.clockOffsetMs = reply.ownerNow - receivedAt;
    const stamped = reply.proposals.map((item) => stampRemoteProposal(item, owner.peer, reply.ownerNow));
    const signature = snapshotSignature(stamped);
    const changed = signature !== owner.signature;
    owner.signature = signature;
    owner.proposals = stamped;
    if (changed) this.deps.changed();
  }
}
