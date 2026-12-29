import { createHash, randomBytes } from "node:crypto";

// Optional routing hints inside the opaque native binding revision. Nothing
// here authenticates a route. Old revisions, including UUIDs, have no rank.
// One weight per runtime, independent of any identity or session material.
export function relayWeight() {
  return BigInt("0x" + randomBytes(12).toString("hex"));
}

export interface RouteRank {
  links: number;
  weight: bigint;
  reflection?: { salt: string; digest: string };
}

function fingerprint(salt: string, destination: string, source: string) {
  return createHash("sha256").update(JSON.stringify([salt, destination, source])).digest("hex").slice(0, 24);
}

export function reflects(rank: RouteRank, destination: string, recipient: string) {
  const tag = rank.reflection;
  return tag && fingerprint(tag.salt, destination, recipient) === tag.digest;
}

export function nativeRouteRevision(weight: bigint, upstream: RouteRank | undefined, destination: string, via?: string) {
  const nonce = randomBytes(16);
  // Count at least the last link behind an opaque relay. No claim about
  // its other hops. Never copy a received fingerprint into another view.
  const links = (upstream?.links ?? (via ? 1 : 0)) + 1;
  const sum = weight + (upstream?.weight ?? 0n);
  const salt = nonce.toString("hex");
  // 63 ASCII bytes at most. Do not truncate the independent binding nonce.
  const revision = `m1.${links}.${sum.toString(16)}.${salt}`;
  if (!via || upstream) return { revision };
  // The first modern relay sees the opaque source directly. Only peers
  // already entitled to see that source may get the alternate encoding.
  const bytes = Buffer.from(salt + weight.toString(16).padStart(24, "0") + fingerprint(salt, destination, via), "hex");
  return { revision, transit: "m2.2." + bytes.toString("base64url") };
}

export function routeRank(revision: string): RouteRank | undefined {
  if (/^m2\.2\.[A-Za-z0-9_-]{54}$/.test(revision)) {
    const bytes = Buffer.from(revision.slice(5), "base64url");
    if (bytes.toString("base64url") !== revision.slice(5)) return;
    return {
      links: 2, weight: BigInt("0x" + bytes.toString("hex", 16, 28)),
      reflection: { salt: bytes.toString("hex", 0, 16), digest: bytes.toString("hex", 28) },
    };
  }
  const match = /^m1\.([1-7])\.(0|[1-9a-f][0-9a-f]{0,24})\.[0-9a-f]{32}$/.exec(revision);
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
