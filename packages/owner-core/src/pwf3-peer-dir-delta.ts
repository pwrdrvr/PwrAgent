import { Pwf3CollectionId, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { PeerDirDelta, PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";

export { buildPeerDirDelta } from "./pwf3-domain-projections";

export interface DirectorySnapshot {
  epoch: bigint;
  seq: bigint;
  peers: ReadonlyMap<string, PeerDirectoryEntry>;
}

// Validate in proportion to the edit, before either a private mutable
// replica or a copied snapshot advances the cursor.
export function acceptsPeerDirDelta(snapshot: DirectorySnapshot, delta: PeerDirDelta) {
  const { epoch, baseSeq, newSeq, removes, upserts } = delta;
  if (epoch !== snapshot.epoch || baseSeq !== snapshot.seq || newSeq <= baseSeq
    || newSeq > 0xffffffffffffffffn) return false;
  const touched = new Set(removes);
  if (touched.size !== removes.length || removes.some(id => !snapshot.peers.has(id))) return false;
  for (const peer of upserts) {
    if (touched.has(peer.peerId)) return false;
    touched.add(peer.peerId);
  }
  return true;
}

// Order is presentation state. Only peer identity participates in replication.
export function applyPeerDirDelta(snapshot: DirectorySnapshot, delta: PeerDirDelta):
  | { kind: "applied"; snapshot: DirectorySnapshot }
  | { kind: "resync"; request: CollectionRead } {
  if (!acceptsPeerDirDelta(snapshot, delta)) return {
    kind: "resync", request: { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null },
  };
  const peers = new Map(snapshot.peers);
  for (const id of delta.removes) peers.delete(id);
  for (const peer of delta.upserts) peers.set(peer.peerId, structuredClone(peer));
  return { kind: "applied", snapshot: { epoch: delta.epoch, seq: delta.newSeq, peers } };
}
