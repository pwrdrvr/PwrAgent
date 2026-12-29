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

function fingerprint(salt: string, destination: string, source: string, binding?: string) {
  const input = binding ? [salt, destination, source, binding] : [salt, destination, source];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 24);
}

export function reflects(rank: RouteRank, destination: string, recipient: string, binding?: string) {
  const tag = rank.reflection;
  if (!tag || rank.links > 2 && !binding?.startsWith("m1.")) return false;
  return fingerprint(tag.salt, destination, recipient, rank.links === 2 ? undefined : binding) === tag.digest;
}

export interface ReflectionWitness {
  source: string;
  binding: string;
}

// Search only when a changed native binding carries a mark. Split horizon
// often omits a large local star on one arm, so try the first few rows of
// both arms before the rotating batch. Never rotate a route selection map.
export function findReflectionWitness<T>(
  via: string,
  directories: ReadonlyMap<string, { keys(): Iterable<string> }>,
  bindings: Map<string, T>,
  match: (source: string, route: T) => ReflectionWitness | undefined,
) {
  const probe = (peer: string) => {
    let checked = 0;
    for (const source of directories.get(peer)?.keys() ?? []) {
      if (++checked > 4) break;
      const route = bindings.get(source);
      if (!route) continue;
      const found = match(source, route);
      if (found) return found;
    }
  };
  const upstream = probe(via);
  if (upstream) return upstream;
  for (const peer of directories.keys()) {
    if (peer === via) continue;
    const alternate = probe(peer);
    if (alternate) return alternate;
    break;
  }
  // No per-peer scan on each update. Retrying a circulating binding
  // advances the search even when the source was outside both prefixes.
  const missed: string[] = [];
  for (const [source, route] of bindings) {
    const found = match(source, route);
    if (found) return found;
    missed.push(source);
    if (missed.length === 8) break;
  }
  if (bindings.size > missed.length) {
    for (const source of missed) {
      const route = bindings.get(source)!;
      bindings.delete(source);
      bindings.set(source, route);
    }
  }
}

export function nativeRouteRevision(weight: bigint, upstream: RouteRank | undefined, destination: string, via?: string,
  witness?: ReflectionWitness) {
  const nonce = randomBytes(16);
  // Count at least the last link behind an opaque relay. No claim about
  // its other hops. Never copy a received fingerprint into another view.
  const links = (upstream?.links ?? (via ? 1 : 0)) + 1;
  const sum = weight + (upstream?.weight ?? 0n);
  const salt = nonce.toString("hex");
  // 63 ASCII bytes at most. Do not truncate the independent binding nonce.
  const revision = `m1.${links}.${sum.toString(16)}.${salt}`;
  if (!via || links > 7 || upstream && (!upstream.reflection || !witness)) return { revision };
  // Only the first modern relay has a directly visible source. Farther
  // along the route a candidate ID alone must not reveal a match.
  const digest = fingerprint(salt, destination, witness?.source ?? via, witness?.binding);
  const bytes = Buffer.from(salt + sum.toString(16).padStart(links === 2 ? 24 : 26, "0") + digest, "hex");
  return { revision, transit: `m2.${links}.` + bytes.toString("base64url") };
}

export function routeRank(revision: string): RouteRank | undefined {
  if (/^m2\.(?:2\.[A-Za-z0-9_-]{54}|[3-7]\.[A-Za-z0-9_-]{55})$/.test(revision)) {
    const bytes = Buffer.from(revision.slice(5), "base64url");
    if (bytes.toString("base64url") !== revision.slice(5)) return;
    const links = Number(revision[3]);
    const end = bytes.length - 12;
    const weight = BigInt("0x" + bytes.toString("hex", 16, end));
    if (weight > BigInt(links - 1) * ((1n << 96n) - 1n)) return;
    return {
      links, weight,
      reflection: { salt: bytes.toString("hex", 0, 16), digest: bytes.toString("hex", end) },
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
