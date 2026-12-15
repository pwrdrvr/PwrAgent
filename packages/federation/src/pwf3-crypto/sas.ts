import { randomBytes } from "node:crypto";
import { type Bytes, check, equalSecret, fixed, hash, lp, once, u64 } from "./errors";
import type { Peer, Pin } from "./pairing-guard";

function commitment(key: Bytes, nonce: Bytes) {
  return hash("PWF3-pair-commit-v3\0", fixed(key), fixed(nonce));
}

// Four pronounceable words, three independent four-bit syllables each.
const syllables = "ba ce di fo gu ha je ki lo mu na pe ri so tu va".split(" ");

export function sas(host: Peer, viewer: Pin, hostNonce: Bytes, viewerNonce: Bytes) {
  const digest = hash("PWF3-pair-sas-v3\0", Buffer.from([3]), lp(host.id), lp(viewer.id),
    fixed(host.key), fixed(viewer.key), fixed(hostNonce), fixed(viewerNonce), u64(viewer.scopes));
  const words = digest.subarray(4, 10).toString("hex").match(/.../g)!.map(group =>
    Array.from(group, digit => syllables[parseInt(digit, 16)]).join(""));
  return { digest, words, code: String(digest.readUInt32BE() % 1000000).padStart(6, "0") };
}

export function commitSas(viewer: Pin) {
  const nonce = randomBytes(32);
  const local = { ...viewer, key: Buffer.from(viewer.key) };
  return {
    commitment: commitment(local.key, nonce),
    reveal: once((challenge: { host: Peer; nonce: Bytes }) => ({
      nonce, display: sas(challenge.host, local, challenge.nonce, nonce),
    })),
  };
}

export function challengeSas(host: Peer, viewer: Pin, committed: Bytes) {
  const expected = Buffer.from(fixed(committed));
  const remote = { ...viewer, key: Buffer.from(fixed(viewer.key)) };
  const local = { ...host, key: Buffer.from(fixed(host.key)) };
  const nonce = randomBytes(32);
  return {
    challenge: { host, nonce: Buffer.from(nonce), pairId: randomBytes(16) },
    verify: once((reveal: Bytes) => {
      check(equalSecret(expected, commitment(remote.key, reveal)), "commitment mismatch");
      return sas(local, remote, nonce, reveal);
    }),
  };
}
