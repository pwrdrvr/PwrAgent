import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { type Bytes, check, equalSecret, fixed, hash, join, lp, once, u64 } from "./errors";
import type { Identity, Pin } from "./pairing-guard";
import { verifyIdentity, x25519 } from "./sigma-i";

export interface Enrollment extends Pin {
  name: string;
}

export function associatedData(role: "host" | "viewer", peer: Enrollment) {
  return join("PWF3-cpace-ad-", role, "-v3\0", lp(peer.id), lp(peer.name), fixed(peer.key), u64(peer.scopes));
}

function lengthPrefix(n: number) {
  const prefix = [];
  while (n >= 128) {
    prefix.push((n & 127) | 128);
    n >>>= 7;
  }
  prefix.push(n);
  return Buffer.from(prefix);
}

function lv(data: Bytes) {
  return join(lengthPrefix(data.length), data);
}

const p = (1n << 255n) - 19n;

function power(base: bigint, exponent: bigint) {
  let result = 1n;
  for (let i = exponent; i; i >>= 1n) {
    if (i & 1n) result = result * base % p;
    base = base * base % p;
  }
  return result;
}

// draft-irtf-cfrg-cpace-17 §7.2, Appendix A.5. JS BigInt field
// arithmetic is variable-time. Private scalar operations use OpenSSL.
export function generator(password: Bytes, context: Bytes, sid: Bytes) {
  const domain = lv(Buffer.from("CPace255"));
  const prs = lv(password);
  const pad = Buffer.alloc(Math.max(0, 127 - domain.length - prs.length));
  const digest = createHash("sha512").update(domain).update(prs).update(lv(pad))
    .update(lv(context)).update(lv(sid)).digest();
  prs.fill(0);
  const bytes = digest.subarray(0, 32);
  bytes[31] = bytes.readUInt8(31) & 127;
  const r = BigInt("0x" + bytes.reverse().toString("hex"));
  digest.fill(0);
  const a = 486662n;
  const v = (p - a) * power((1n + 2n * r * r) % p, p - 2n) % p;
  const epsilon = power((v * v * (v + a) + v) % p, (p - 1n) / 2n);
  const x = (epsilon * v + (epsilon + p - 1n) * (a / 2n)) % p;
  return Buffer.from(x.toString(16).padStart(64, "0"), "hex").reverse();
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newCode() {
  return Array.from(randomBytes(16), n => alphabet.charAt(n & 31)).join("");
}

function validateCode(code: string) {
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

export function pairingUri({ peer, name, ep, code }: ReturnType<typeof parsePairingUri>) {
  const uri = "pwragent://pair?" + new URLSearchParams({ peer, name, ep }) + "#code=" + code;
  parsePairingUri(uri);
  return uri;
}

// Viewer initiates (transcript_ir). Both peers must supply the same
// fresh public session id and the exact enrollment data they approved.
export function startCpace(role: "viewer" | "host", identity: Identity, code: string,
  sid: Bytes, host: Enrollment, viewer: Enrollment, now: () => number = Date.now) {
  validateCode(code);
  check(sid.length >= 16 && sid.length <= 64 && !(viewer.scopes & ~host.scopes));
  const local = role === "viewer" ? viewer : host;
  const remote = role === "viewer" ? host : viewer;
  check(identity.id === local.id && equalSecret(identity.key, local.key)
    && !equalSecret(host.key, viewer.key));
  const remoteKey = Buffer.from(fixed(remote.key));
  const session = Buffer.from(sid);
  const hostAd = associatedData("host", host);
  const viewerAd = associatedData("viewer", viewer);
  const expires = now() + 300000;
  const password = Buffer.from(code);
  const base = generator(password, join("PWF3-cpace-v3\0", lp(viewer.id), lp(host.id)), session);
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
      isk = createHash("sha512").update(lv(Buffer.from("CPace255_ISK"))).update(lv(session))
        .update(lengthPrefix(shared.length)).update(shared)
        .update(lv(viewerShare)).update(lv(viewerAd))
        .update(lv(hostShare)).update(lv(hostAd)).digest();
      const digest = hash("PWF3-pair-confirm-v3\0", isk, hostAd, viewerAd);
      confirmation = Buffer.from(hkdfSync("sha256", isk, session, "PWF3-pair-confirm-v3\0", 32));
      const signature = identity.sign(digest);
      const key = Buffer.from(hkdfSync("sha256", isk, confirmation, "PWF3-pair-enrollment-v3\0", 32));
      enrollment = key;
      return { signature, verify: once((proof: Bytes) => {
        try {
          check(active && now() < expires);
          verifyIdentity(remoteKey, digest, proof);
          return Buffer.from(key);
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
