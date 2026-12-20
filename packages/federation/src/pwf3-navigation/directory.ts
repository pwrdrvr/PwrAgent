import { isDeepStrictEqual } from "node:util";
import { directoryMetadata } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { PeerDirDelta, PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { CborSizeError, check, encodeCbor } from "../pwf3/cbor";
import { body, record, seq, string, tuple, uint } from "./wire";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";

export function peerRow(peer: PeerDirectoryEntry) {
  // DetCBOR decodes safe integers to number irrespective of the source type.
  const features = seq(peer.coreFeatures);
  return tuple(peer.peerId, peer.displayName, features <= Number.MAX_SAFE_INTEGER ? Number(features) : features,
    peer.domainProfiles, peer.statusFlags, peer.desktop && encodeValue(directoryMetadata, peer.desktop));
}

export function readPeer(row: DetCbor): PeerDirectoryEntry {
  const m = record(row);
  const domainProfiles = new Map<number, number>();
  for (const [key, value] of record(m.get(4))) domainProfiles.set(uint(key, 65535), uint(value, 65535));
  return { peerId: string(m.get(1)), displayName: string(m.get(2)), coreFeatures: seq(m.get(3)),
    domainProfiles, statusFlags: uint(m.get(5), 65535),
    ...(m.has(6) && { desktop: decodeValue(directoryMetadata, m.get(6)!) }) };
}

export function readDelta(payload: Uint8Array): PeerDirDelta {
  const m = body(payload);
  const upserts = m.get(4);
  const removes = m.get(5);
  check(Array.isArray(upserts) && Array.isArray(removes) && upserts.length + removes.length <= 200);
  return { epoch: seq(m.get(1)), baseSeq: seq(m.get(2)), newSeq: seq(m.get(3)),
    upserts: upserts.map(readPeer), removes: removes.map(string) };
}

function unchanged(a: PeerDirectoryEntry, b: PeerDirectoryEntry) {
  if (!isDeepStrictEqual(a.desktop, b.desktop) || a.displayName !== b.displayName || a.statusFlags !== b.statusFlags
    || a.coreFeatures !== b.coreFeatures || a.domainProfiles.size !== b.domainProfiles.size) return false;
  for (const [domain, profile] of a.domainProfiles) {
    if (b.domainProfiles.get(domain) !== profile) return false;
  }
  return true;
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

  // Readers must see only flushed revisions. Inventory reconciliation also
  // needs the edits already scheduled for the next revision.
  desiredPeers() {
    const peers = new Map(this.peers);
    for (const [id, peer] of this.pending) {
      if (peer) peers.set(id, peer);
      else peers.delete(id);
    }
    return peers;
  }

  subscribe(send: (payload: Uint8Array) => void) {
    this.sinks.add(send);
    return () => this.sinks.delete(send);
  }

  change(peer: PeerDirectoryEntry | string) {
    // Keep only net edits. A peer that briefly appeared during this batch
    // must not leave a tombstone for every subsequent inventory to visit.
    const id = typeof peer === "string" ? peer : peer.peerId;
    const published = this.peers.get(id);
    if (typeof peer === "string" ? !published : published && unchanged(published, peer)) {
      this.pending.delete(id);
      if (!this.pending.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      return;
    }
    this.pending.set(id, typeof peer === "string" ? null : structuredClone(peer));
    this.timer ??= setTimeout(() => this.flush(), 100);
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.sinks.clear();
  }

  // The host already coalesced and authorized these edits. Within a
  // single flush a row id denotes exactly one immutable owner projection.
  publish(upserts: readonly PeerDirectoryEntry[], removes: readonly string[], encoded: Map<string, Uint8Array>, interested = true) {
    for (const peer of upserts) this.pending.set(peer.peerId, peer);
    for (const id of removes) if (this.peers.has(id)) this.pending.set(id, null);
    this.flush(encoded, interested);
  }

  flush(encoded?: Map<string, Uint8Array>, interested = true) {
    clearTimeout(this.timer);
    this.timer = undefined;
    const upserts = [];
    const removes = [];
    for (const [id, peer] of this.pending) {
      if (peer) {
        upserts.push(peer);
        this.peers.set(id, peer);
      } else if (this.peers.delete(id)) removes.push(id);
    }
    this.pending.clear();
    if (!upserts.length && !removes.length) return;
    const base = this.sequence;
    this.sequence = seq(base + 1n);
    if (!interested) return;
    // A deliberately skipped sequence forces snapshot recovery for oversized bursts.
    const key = encoded && JSON.stringify([String(this.epoch), String(base), upserts.map(row => row.peerId), removes]);
    const shared = key && encoded?.get(key);
    if (shared) {
      for (const send of this.sinks) send(shared);
      return;
    }
    let payload: Uint8Array | undefined;
    try {
      if (upserts.length + removes.length <= 200) {
        payload = encodeCbor(tuple(this.epoch, base, this.sequence, upserts.map(peerRow), removes));
      }
    } catch (error) {
      if (!(error instanceof CborSizeError)) throw error;
    }
    if (!payload || payload.length > 65536) {
      const skipped = this.sequence;
      this.sequence = seq(skipped + 1n);
      payload = encodeCbor(tuple(this.epoch, skipped, this.sequence, [], []));
    } else if (key) encoded?.set(key, payload);
    for (const send of this.sinks) send(payload);
  }
}
