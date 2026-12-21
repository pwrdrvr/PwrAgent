import { expect, it, vi } from "vitest";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { applyPeerDirDelta, buildPeerDirDelta, type DirectorySnapshot } from "../pwf3-peer-dir-delta";
import { NavigationBaselineLruCache } from "../navigation-baseline-lru-cache";

it("tracks an authoritative unordered directory across churn and requires snapshots on gaps", () => {
  let seed = 765;
  const random = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0);
  let state: DirectorySnapshot = { epoch: 1n, seq: 0n, peers: new Map() };
  const oracle = new Map<string, PeerDirectoryEntry>();
  for (let i = 0; i < 180; i++) {
    const previous = [...oracle.values()];
    const peerId = String(random() % 13);
    const action = random() % 7;
    if (action === 0) oracle.delete(peerId);
    else if (action !== 1) oracle.set(peerId, {
      peerId, displayName: peerId, statusFlags: action, coreFeatures: 0n,
      domainProfiles: new Map([[1, random() % 8]]),
    });
    const epoch = action === 2 ? state.epoch + 1n : state.epoch;
    const baseSeq = action === 3 ? state.seq + 1n : state.seq;
    const newSeq = baseSeq + 1n;
    const delta = buildPeerDirDelta(previous, [...oracle.values()].reverse(), { epoch, baseSeq, newSeq });
    const result = applyPeerDirDelta(state, delta);
    expect(result.kind).toBe(action === 2 || action === 3 ? "resync" : "applied");
    state = result.kind === "applied" ? result.snapshot : { epoch, seq: newSeq, peers: new Map(oracle) };
    expect(state.peers).toEqual(oracle);
    expect(applyPeerDirDelta(state, delta).kind).toBe("resync");
  }
});

it("preserves a routing-only change through the owner delta builder and replica", () => {
  const peer: PeerDirectoryEntry = {
    peerId: "owner", displayName: "Owner", statusFlags: 1, coreFeatures: 8n, domainProfiles: new Map([[1, 2]]),
    desktop: { role: "client", status: "connected", capabilities: [], routeRevision: "first" },
  };
  const next = { ...peer, desktop: { ...peer.desktop!, routeRevision: "second" } };
  const delta = buildPeerDirDelta([peer], [next], { epoch: 1n, baseSeq: 0n, newSeq: 1n });
  expect(delta.upserts).toEqual([next]);
  const replica = applyPeerDirDelta({ epoch: 1n, seq: 0n, peers: new Map([[peer.peerId, peer]]) }, delta);
  expect(replica).toEqual({ kind: "applied", snapshot: { epoch: 1n, seq: 1n, peers: new Map([[peer.peerId, next]]) } });
});

it("evicts the coldest baseline within a peer before displacing another peer", () => {
  const cache = new NavigationBaselineLruCache(12, 6);
  for (const key of ["a", "b"]) cache.set("one", key, new Uint8Array(3));
  cache.set("two", "x", new Uint8Array(3));
  cache.get("one", "a");
  cache.set("one", "c", new Uint8Array(3));
  expect(cache.get("one", "b")).toBeUndefined();
  expect(cache.retainedBytes).toBe(9);
});

it("preserves global eviction order without a tighter peer quota", () => {
  const cache = new NavigationBaselineLruCache(8);
  cache.set("b", "x", new Uint8Array(1));
  cache.set("a", "y", new Uint8Array(2));
  cache.set("a", "x", new Uint8Array(7));
  expect(cache.retainedBytes).toBe(7);
});

it("replaces a peer quota without restarting a set scan per eviction", () => {
  const cache = new NavigationBaselineLruCache(16, 8);
  const value = new Uint8Array(1);
  for (let i = 0; i < 8; i++) cache.set("a", String(i), value);
  const scans = vi.spyOn(Set.prototype, "values");
  let count: number;
  try {
    for (let i = 8; i < 16; i++) cache.set("a", String(i), value);
    count = scans.mock.calls.length;
  } finally {
    scans.mockRestore();
  }
  expect(count).toBe(0);
  for (let i = 0; i < 16; i++) expect(cache.get("a", String(i))).toEqual(i < 8 ? undefined : value);
});
