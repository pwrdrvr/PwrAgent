import type { PeerDirDelta, PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { CborSizeError, check, encodeCbor } from "../pwf3/cbor";
import { body, record, seq, string, tuple, uint } from "./wire";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";

export function peerRow(peer: PeerDirectoryEntry) {
  // DetCBOR decodes safe integers to number irrespective of the source type.
  const features = seq(peer.coreFeatures);
  return tuple(peer.peerId, peer.displayName, features <= Number.MAX_SAFE_INTEGER ? Number(features) : features,
    peer.domainProfiles, peer.statusFlags);
}

export function readPeer(row: DetCbor): PeerDirectoryEntry {
  const m = record(row);
  const domainProfiles = new Map<number, number>();
  for (const [key, value] of record(m.get(4))) domainProfiles.set(uint(key, 65535), uint(value, 65535));
  return { peerId: string(m.get(1)), displayName: string(m.get(2)), coreFeatures: seq(m.get(3)),
    domainProfiles, statusFlags: uint(m.get(5)) };
}

export function readDelta(payload: Uint8Array): PeerDirDelta {
  const m = body(payload);
  const upserts = m.get(4);
  const removes = m.get(5);
  check(Array.isArray(upserts) && Array.isArray(removes));
  return { epoch: seq(m.get(1)), baseSeq: seq(m.get(2)), newSeq: seq(m.get(3)),
    upserts: upserts.map(readPeer), removes: removes.map(string) };
}

// One publisher per visibility cohort. Encode once, then fan out the same bytes.
export class PeerDirectoryPublisher {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<string, PeerDirectoryEntry | null>();
  private readonly sinks = new Set<(payload: Uint8Array) => void>();
  private readonly peers = new Map<string, PeerDirectoryEntry>();
  private sequence = 0n;

  constructor(readonly epoch: bigint, initial: readonly PeerDirectoryEntry[] = []) {
    seq(epoch);
    for (const peer of initial) this.peers.set(peer.peerId, structuredClone(peer));
  }

  get currentSeq() { return this.sequence; }

  snapshot() {
    return { epoch: this.epoch, seq: this.sequence, peers: structuredClone(this.peers) };
  }

  subscribe(send: (payload: Uint8Array) => void) {
    this.sinks.add(send);
    return () => this.sinks.delete(send);
  }

  change(peer: PeerDirectoryEntry | string) {
    if (typeof peer === "string") this.pending.set(peer, null);
    else this.pending.set(peer.peerId, structuredClone(peer));
    this.timer ??= setTimeout(() => this.flush(), 100);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const upserts = [];
    const removes = [];
    for (const [id, peer] of this.pending) {
      if (peer) {
        upserts.push(peerRow(peer));
        this.peers.set(id, peer);
      } else if (this.peers.delete(id)) removes.push(id);
    }
    this.pending.clear();
    if (!upserts.length && !removes.length) return;
    const base = this.sequence;
    this.sequence = seq(base + 1n);
    // A deliberately skipped sequence forces snapshot recovery for oversized bursts.
    let payload: Uint8Array | undefined;
    try {
      if (upserts.length + removes.length <= 200) {
        payload = encodeCbor(tuple(this.epoch, base, this.sequence, upserts, removes));
      }
    } catch (error) {
      if (!(error instanceof CborSizeError)) throw error;
    }
    if (!payload || payload.length > 65536) {
      const skipped = this.sequence;
      this.sequence = seq(skipped + 1n);
      payload = encodeCbor(tuple(this.epoch, skipped, this.sequence, [], []));
    }
    for (const send of this.sinks) send(payload);
  }
}
