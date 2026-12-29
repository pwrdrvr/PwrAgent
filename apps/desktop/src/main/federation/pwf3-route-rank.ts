import { randomBytes } from "node:crypto";

// Optional routing hints inside the opaque native binding revision. Nothing
// here authenticates a route. Old revisions, including UUIDs, have no rank.
// One weight per runtime, independent of any identity or session material.
export function relayWeight() {
  return BigInt("0x" + randomBytes(12).toString("hex"));
}

export interface RouteRank {
  links: number;
  weight: bigint;
}

export function nativeRouteRevision(weight: bigint, upstream?: RouteRank) {
  const links = (upstream?.links ?? 0) + 1;
  const sum = weight + (upstream?.weight ?? 0n);
  // 63 ASCII bytes at most. Do not truncate the independent binding nonce.
  return `m1.${links}.${sum.toString(16)}.${randomBytes(16).toString("hex")}`;
}

export function routeRank(revision: string): RouteRank | undefined {
  const match = /^m1\.([1-8])\.(0|[1-9a-f][0-9a-f]{0,24})\.[0-9a-f]{32}$/.exec(revision);
  if (!match) return;
  const links = Number(match[1]);
  const weight = BigInt("0x" + match[2]);
  if (weight <= BigInt(links) * ((1n << 96n) - 1n)) return { links, weight };
}

// The sum of intermediate weights is unchanged on reversal. Adding the
// same prefix preserves order, so a selected shortest path and its suffixes
// agree with reverse-origin checks. Never infer a loop from a weight match.
export function preferRoute(candidate: RouteRank, source: string, current: RouteRank, via: string) {
  if (candidate.links !== current.links) return candidate.links < current.links;
  if (candidate.weight !== current.weight) return candidate.weight < current.weight;
  return source < via;
}
