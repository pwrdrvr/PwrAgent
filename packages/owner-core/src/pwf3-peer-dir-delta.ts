import { Pwf3CollectionId, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { PeerDirDelta, PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";

export { buildPeerDirDelta } from "./pwf3-domain-projections";

export interface DirectorySnapshot {
  epoch: bigint;
  seq: bigint;
  peers: ReadonlyMap<string, PeerDirectoryEntry>;
}

// Order is presentation state. Only peer identity participates in replication.
export function applyPeerDirDelta(snapshot: DirectorySnapshot, delta: PeerDirDelta):
  | { kind: "applied"; snapshot: DirectorySnapshot }
  | { kind: "resync"; request: CollectionRead } {
  const { epoch, baseSeq, newSeq, removes, upserts } = delta;
  const resync = {
    kind: "resync", request: { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null },
  } as const;
  if (epoch !== snapshot.epoch || baseSeq !== snapshot.seq || newSeq <= baseSeq
    || newSeq > 0xffffffffffffffffn) return resync;
  const touched = new Set(removes);
  if (touched.size !== removes.length) return resync;
  const peers = new Map(snapshot.peers);
  for (const id of removes) {
    if (!peers.delete(id)) return resync;
  }
  for (const peer of upserts) {
    if (touched.has(peer.peerId)) return resync;
    touched.add(peer.peerId);
    peers.set(peer.peerId, { ...peer, domainProfiles: new Map(peer.domainProfiles) });
  }
  return { kind: "applied", snapshot: { epoch, seq: newSeq, peers } };
}
