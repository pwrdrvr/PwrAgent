import { timingSafeEqual } from "node:crypto";
import { type Bytes, check, fixed, hash } from "./errors";

export interface Peer {
  id: string;
  key: Bytes;
}

export interface Pin extends Peer {
  scopes: bigint;
  revoked?: boolean;
}

export interface Identity extends Peer {
  sign(message: Bytes): Bytes;
}

export interface Pwf3IdentityKeyStore {
  loadOrCreate(): Promise<Identity>;
}

// Cache only local ID digests. Never cache a match, key, scope or revocation
// decision. Replacing a pin releases its entry when the owner drops it.
const pinIds = new WeakMap<Pin, { id: string; digest: Bytes }>();

function pinDigest(pin: Pin) {
  const id = pin.id;
  const cached = pinIds.get(pin);
  if (cached && cached.id === id) return cached.digest;
  const digest = hash(id);
  pinIds.set(pin, { id, digest });
  return digest;
}

export function pinnedScopes(peer: Peer, pins: readonly Pin[]) {
  const id = hash(peer.id);
  let found = 0;
  let scopes = 0n;
  for (const pin of pins) {
    const match = Number(timingSafeEqual(fixed(pin.key), fixed(peer.key)))
      & Number(timingSafeEqual(id, pinDigest(pin))) & Number(!pin.revoked);
    scopes |= pin.scopes & -BigInt(match);
    found += match;
  }
  check(found === 1, "untrusted peer");
  return scopes;
}

export function checkPairingHeaders(headers: Readonly<Record<string, unknown>>,
  allowedHosts: readonly string[], trustedTunnel = false) {
  let hosts = 0;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    check(lower !== "origin", "browser origin");
    if (lower === "host") {
      check(typeof value === "string" && value && allowedHosts.includes(value), "invalid host");
      hosts++;
    }
    if (!trustedTunnel) {
      check(!/^(forwarded$|x-forwarded-|x-real-ip$|cf-connecting-ip$|true-client-ip$)/.test(lower));
    }
  }
  check(hosts === 1);
}

export class PairingLimiter {
  private attempts: { source: string; at: number }[] = [];
  private pending = 0;

  constructor(private readonly now: () => number = Date.now) {}

  admit(source: string, prompt = false) {
    const at = this.now();
    this.attempts = this.attempts.filter(item => at - item.at < 60000);
    check(source && this.attempts.length < 20
      && this.attempts.filter(item => item.source === source).length < 5
      && (!prompt || this.pending < 4), "pairing locked");
    this.attempts.push({ source, at });
    if (prompt) this.pending++;
    let active = prompt;
    return () => {
      if (active) this.pending--;
      active = false;
    };
  }
}
