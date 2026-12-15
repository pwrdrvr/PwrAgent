import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { elligator2MapToCurve } from "./elligator2";
import { type Bytes, check, equalSecret, fixed, hash, join, lp, once, u64 } from "./errors";
import type { Identity, Pin } from "./pairing-guard";
import { verifyIdentity, x25519 } from "./sigma-i";

export interface Enrollment extends Pin {
  name: string;
}

export function associatedData(role: "host" | "viewer", peer: Enrollment): Buffer {
  return join("PWF3-cpace-ad-", role, "-v3\0", lp(peer.id), lp(peer.name), fixed(peer.key), u64(peer.scopes));
}

export function cpaceContext(viewerId: string, hostId: string): Buffer {
  check(viewerId.length > 0 && hostId.length > 0, "invalid peer id");
  return join("PWF3-cpace-v3\0", lp(viewerId), lp(hostId));
}

function lengthPrefix(n: number): Buffer {
  const prefix: number[] = [];
  while (n >= 128) {
    prefix.push((n & 127) | 128);
    n >>>= 7;
  }
  prefix.push(n);
  return Buffer.from(prefix);
}

function lv(data: Bytes): Buffer {
  return join(lengthPrefix(data.length), data);
}

// draft-irtf-cfrg-cpace-17 §7.2, Appendix A.5 (CPace255).
// Uses constant-time fixed-limb GF(2^255 - 19) Elligator 2 mapping and
// OpenSSL X25519 for private scalar multiplication.
export function generator(password: Bytes, context: Bytes, sid: Bytes): Buffer {
  const domain = lv(Buffer.from("CPace255"));
  const prs = lv(password);
  const pad = Buffer.alloc(Math.max(0, 127 - domain.length - prs.length));
  const digest = createHash("sha512").update(domain).update(prs).update(lv(pad))
    .update(lv(context)).update(lv(sid)).digest();
  try {
    return elligator2MapToCurve(digest.subarray(0, 32));
  } finally {
    prs.fill(0);
    digest.fill(0);
  }
}

export function cpaceIsk(
  sid: Bytes,
  shared: Bytes,
  viewerShare: Bytes,
  viewerAd: Bytes,
  hostShare: Bytes,
  hostAd: Bytes,
): Buffer {
  return createHash("sha512")
    .update(lv(Buffer.from("CPace255_ISK")))
    .update(lv(sid))
    .update(lengthPrefix(shared.length))
    .update(shared)
    .update(lv(fixed(viewerShare)))
    .update(lv(viewerAd))
    .update(lv(fixed(hostShare)))
    .update(lv(hostAd))
    .digest();
}

export function cpaceConfirmDigest(isk: Bytes, hostAd: Bytes, viewerAd: Bytes): Buffer {
  return hash("PWF3-pair-confirm-v3\0", isk, hostAd, viewerAd);
}

export function cpaceConfirmInput(role: "host" | "viewer", confirmDigest: Bytes): Buffer {
  return join("PWF3-pair-confirm-", role, "-v3\0", fixed(confirmDigest));
}

export function cpaceDeriveKeys(isk: Bytes, sid: Bytes): { confirmationKey: Buffer; enrollmentKey: Buffer } {
  const confirmationKey = Buffer.from(hkdfSync("sha256", isk, sid, "PWF3-pair-confirm-v3\0", 32));
  const enrollmentKey = Buffer.from(hkdfSync("sha256", isk, confirmationKey, "PWF3-pair-enrollment-v3\0", 32));
  return { confirmationKey, enrollmentKey };
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newCode(): string {
  return Array.from(randomBytes(16), n => alphabet.charAt(n & 31)).join("");
}

function validateCode(code: string): void {
  check(/^[0-9A-HJKMNP-TV-Z]{16,64}$/.test(code), "invalid pairing code");
}

export function parsePairingUri(value: string) {
  const uri = new URL(value);
  const params = uri.searchParams;
  check(uri.protocol === "pwragent:" && uri.host === "pair" && !uri.username && !uri.password
    && !uri.pathname && params.size === 3);
  const peer = params.get("peer");
  const name = params.get("name");
  const ep = params.get("ep");
  check(peer && name && ep && uri.hash.startsWith("#code="));
  const endpoint = new URL(ep);
  check(["ws:", "wss:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password
    && !endpoint.hash && !endpoint.search);
  const code = uri.hash.slice(6);
  validateCode(code);
  return { peer, name, ep, code };
}

export function pairingUri({ peer, name, ep, code }: ReturnType<typeof parsePairingUri>): string {
  const uri = "pwragent://pair?" + new URLSearchParams({ peer, name, ep }) + "#code=" + code;
  parsePairingUri(uri);
  return uri;
}

// Viewer initiates (draft-irtf-cfrg-cpace-17 transcript_ir). Both peers must
// supply the same fresh public session id and the exact enrollment data they approved.
export function startCpace(role: "viewer" | "host", identity: Identity, code: string,
  sid: Bytes, host: Enrollment, viewer: Enrollment, now: () => number = Date.now) {
  validateCode(code);
  check(sid.length >= 16 && sid.length <= 64 && !(viewer.scopes & ~host.scopes));
  const local = role === "viewer" ? viewer : host;
  const remote = role === "viewer" ? host : viewer;
  const remoteRole: "host" | "viewer" = role === "viewer" ? "host" : "viewer";
  check(identity.id === local.id && equalSecret(identity.key, local.key)
    && !equalSecret(host.key, viewer.key));
  const remoteKey = Buffer.from(fixed(remote.key));
  const session = Buffer.from(sid);
  const hostAd = associatedData("host", host);
  const viewerAd = associatedData("viewer", viewer);
  const expires = now() + 300000;
  const password = Buffer.from(code);
  const base = generator(password, cpaceContext(viewer.id, host.id), session);
  password.fill(0);
  const secret = randomBytes(32);
  const share = x25519(secret, base);
  base.fill(0);
  let active = true;
  let enrollment: Buffer | undefined;
  function cancel() {
    active = false;
    secret.fill(0);
    enrollment?.fill(0);
  }
  const exchange = once((other: Bytes) => {
    let shared: Buffer | undefined;
    let isk: Buffer | undefined;
    let confirmation: Buffer | undefined;
    try {
      check(active && now() < expires);
      shared = x25519(secret, fixed(other));
      const viewerShare = role === "viewer" ? share : other;
      const hostShare = role === "host" ? share : other;
      isk = cpaceIsk(session, shared, viewerShare, viewerAd, hostShare, hostAd);
      const digest = cpaceConfirmDigest(isk, hostAd, viewerAd);
      const derived = cpaceDeriveKeys(isk, session);
      confirmation = derived.confirmationKey;
      const signature = identity.sign(cpaceConfirmInput(role, digest));
      enrollment = derived.enrollmentKey;
      return { signature, verify: once((proof: Bytes) => {
        try {
          check(active && now() < expires);
          verifyIdentity(remoteKey, cpaceConfirmInput(remoteRole, digest), proof);
          return Buffer.from(derived.enrollmentKey);
        } finally {
          cancel();
        }
      }) };
    } catch (error) {
      cancel();
      throw error;
    } finally {
      shared?.fill(0);
      secret.fill(0);
      isk?.fill(0);
      confirmation?.fill(0);
    }
  });
  return { share: Buffer.from(share), exchange, cancel };
}
