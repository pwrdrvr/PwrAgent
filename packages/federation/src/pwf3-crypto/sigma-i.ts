import { createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes, verify } from "node:crypto";
import { type Bytes, check, equalSecret, fixed, hash, join, lp, once, u64 } from "./errors";
import { type Identity, type Peer, type Pin, pinnedScopes } from "./pairing-guard";
import { open, seal } from "./record-cipher";

export function x25519(secret: Bytes, point: Bytes) {
  const der = join(Buffer.from("302e020100300506032b656e04220420", "hex"), fixed(secret));
  try {
    const shared = diffieHellman({
      privateKey: createPrivateKey({ format: "der", type: "pkcs8", key: der }),
      publicKey: createPublicKey({ format: "der", type: "spki",
        key: join(Buffer.from("302a300506032b656e032100", "hex"), fixed(point)) }),
    });
    check(!equalSecret(shared, Buffer.alloc(32)), "zero DH");
    return shared;
  } finally {
    der.fill(0);
  }
}

export function verifyIdentity(key: Bytes, data: Bytes, signature: Bytes) {
  const publicKey = createPublicKey({ format: "der", type: "spki",
    key: join(Buffer.from("302a300506032b6570032100", "hex"), fixed(key)) });
  check(verify(null, data, publicKey, fixed(signature, 64)));
}

export interface Negotiation {
  features: bigint;
  profiles: ReadonlyMap<number, number>;
  scopes: bigint;
}

interface Header {
  version: 3;
  ephemeral: Bytes;
  nonce: Bytes;
  features: bigint;
  pq?: Bytes;
}

export type ClientInit = Header & Negotiation;
export type ServerAccept = Header & { auth: Bytes };

// Each exchange owns a fresh ML-KEM-768 key pair. Adapter secrets transfer
// to the schedule for wiping. The adapter destroys its own private key.
export interface HybridKem {
  generate(): { publicKey: Bytes; decapsulate(ciphertext: Bytes): Bytes; destroy(): void };
  encapsulate(key: Bytes): { ciphertext: Bytes; secret: Bytes };
}

function header(features: bigint, secret: Bytes, pq?: Bytes): Header {
  const base = Buffer.alloc(32);
  base[0] = 9;
  return { version: 3, ephemeral: x25519(secret, base), nonce: randomBytes(32), features, pq };
}

export function transcript(client: Header, server: Header) {
  check(client.version === 3 && server.version === 3);
  check((server.features & ~client.features) === 0n, "feature escalation");
  check(!!client.pq === !!server.pq, "hybrid mismatch");
  return join("PWF3-transcript-v3\0", Buffer.from([3]),
    fixed(client.ephemeral), fixed(client.nonce), u64(client.features),
    fixed(server.ephemeral), fixed(server.nonce), u64(server.features),
    ...(client.pq && server.pq ? [lp(fixed(client.pq, 1184)), lp(fixed(server.pq, 1088))] : []));
}

export function signatureInput(role: "client" | "server", digest: Bytes) {
  return join("PWF3-handshake-", role, "-v3\0", fixed(digest));
}

// Offers need range and size checks only. Canonical sorting and binary
// encoding are needed only for the selected profiles sent in server auth.
function validateInit(init: ClientInit) {
  check(init.profiles.size <= 512);
  check(96 + init.profiles.size * 4 + (init.pq?.length ?? 0) <= 4096);
  for (const [id, version] of init.profiles) {
    check(Number.isInteger(id) && id >= 0 && id <= 0xffff);
    check(Number.isInteger(version) && version >= 0 && version <= 0xffff);
  }
}

function profiles(map: ReadonlyMap<number, number>) {
  check(map.size <= 512);
  const bytes = Buffer.alloc(map.size * 4);
  let offset = 0;
  for (const [id, version] of [...map].sort(([a], [b]) => a - b)) {
    check(Number.isInteger(id) && Number.isInteger(version));
    bytes.writeUInt16BE(id, offset);
    bytes.writeUInt16BE(version, offset + 2);
    offset += 4;
  }
  return bytes;
}

function validate(offer: Negotiation, selection: Negotiation) {
  check((selection.scopes & ~offer.scopes) === 0n, "scope escalation");
  for (const [id, version] of selection.profiles) {
    check(offer.profiles.get(id) === version, "profile escalation");
  }
}

// Fixed CBOR map with integer keys and byte-string values. Keys 0..2
// are UTF-8 id, public key and signature. Server also carries packed
// u16 pairs and u64 scopes under keys 3 and 4.
function auth(identity: Identity, message: Bytes, selection?: Negotiation) {
  const fields = [Buffer.from(identity.id), fixed(identity.key), fixed(identity.sign(message), 64)];
  if (selection) fields.push(profiles(selection.profiles), u64(selection.scopes));
  return join(Buffer.from([0xa0 + fields.length]), ...fields.map((value, index) => {
    const n = value.length;
    return n < 24 ? join(Buffer.from([index, 0x40 + n]), value)
      : n < 256 ? join(Buffer.from([index, 0x58, n]), value)
      : join(Buffer.from([index, 0x59]), lp(value));
  }));
}

function parse(data: Buffer, server: boolean) {
  check(data[0] === (server ? 0xa5 : 0xa3));
  let offset = 1;
  function field(index: number) {
    check(data[offset++] === index);
    const tag = data.readUInt8(offset++);
    check(tag >= 0x40 && tag <= 0x59);
    let size = tag - 0x40;
    if (tag === 0x58) {
      size = data.readUInt8(offset++);
      check(size >= 24);
    } else if (tag === 0x59) {
      size = data.readUInt16BE(offset);
      offset += 2;
      check(size >= 256);
    }
    const start = offset;
    offset += size;
    return fixed(data.subarray(start, offset), size);
  }
  const id = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(field(0));
  check(id);
  const key = fixed(field(1));
  const signature = fixed(field(2), 64);
  const selected = new Map<number, number>();
  let scopes = 0n;
  if (server) {
    const pairs = Buffer.from(field(3));
    for (let i = 0; i < pairs.length; i += 4) {
      const profile = pairs.readUInt16BE(i);
      check(!selected.has(profile));
      selected.set(profile, pairs.readUInt16BE(i + 2));
    }
    scopes = Buffer.from(fixed(field(4), 8)).readBigUInt64BE();
  }
  check(offset === data.length);
  return { peer: { id, key }, signature, profiles: selected, scopes };
}

function schedule(secret: Bytes, remote: Bytes, th: Bytes, kem?: Bytes) {
  let dh: Buffer | undefined;
  let ikm: Buffer | undefined;
  try {
    dh = x25519(secret, remote);
    ikm = kem ? join(dh, fixed(kem)) : dh;
    const derive = (label: string) => Buffer.from(hkdfSync("sha256", ikm!, th,
      join("PWF3-", label, "\0", th), 32));
    const s = derive("hs-s2c");
    const c = derive("hs-c2s");
    const c2s = derive("app-c2s");
    const s2c = derive("app-s2c");
    const sessionBindingId = derive("session");
    function destroy() {
      for (const key of [s, c, c2s, s2c, sessionBindingId]) key.fill(0);
    }
    function establish(peer: Peer, scopes: bigint, selected: ReadonlyMap<number, number>) {
      s.fill(0);
      c.fill(0);
      return { c2s, s2c, sessionBindingId, peer, scopes, profiles: selected, zeroize: destroy };
    }
    return { s, c, destroy, establish };
  } finally {
    dh?.fill(0);
    ikm?.fill(0);
    secret.fill(0);
    kem?.fill(0);
  }
}

const zero = Buffer.alloc(12);

export function initiate(identity: Identity, offer: Negotiation, pinned: Pin, kem?: HybridKem) {
  const secret = randomBytes(32);
  let hybrid: ReturnType<HybridKem["generate"]> | undefined;
  let active = true;
  function cancel() {
    if (!active) return;
    active = false;
    secret.fill(0);
    hybrid?.destroy();
  }

  let init: ClientInit;
  let saved: ClientInit;
  try {
    hybrid = kem?.generate();
    init = { ...offer, ...header(offer.features, secret, hybrid?.publicKey) };
    validateInit(init);
    saved = structuredClone(init);
  } catch (error) {
    cancel();
    throw error;
  }
  const accept = once((reply: ServerAccept) => {
    check(active);
    let keys: ReturnType<typeof schedule> | undefined;
    try {
      check(reply.auth.length + 80 + (reply.pq?.length ?? 0) <= 4096);
      const th = hash(transcript(saved, reply));
      keys = schedule(secret, reply.ephemeral, th, hybrid?.decapsulate(reply.pq!));
      const remote = parse(open(keys.s, zero, th, reply.auth), true);
      verifyIdentity(remote.peer.key, signatureInput("server", th), remote.signature);
      pinnedScopes(remote.peer, [pinned]);
      validate(saved, { ...remote, features: reply.features });
      const full = hash(th, reply.auth);
      const finish = seal(keys.c, zero, full, auth(identity, signatureInput("client", full)));
      check(finish.length <= 4096);
      return { finish, session: keys.establish(remote.peer, remote.scopes, remote.profiles) };
    } catch (error) {
      keys?.destroy();
      throw error;
    } finally {
      cancel();
    }
  });
  return { init, accept, cancel };
}

export function respond(identity: Identity, init: ClientInit, selection: Negotiation, kem?: HybridKem) {
  validateInit(init);
  validate(init, selection);
  check(!!init.pq === !!kem, "hybrid mismatch");
  const hybrid = kem?.encapsulate(fixed(init.pq!, 1184));
  const secret = randomBytes(32);
  let keys: ReturnType<typeof schedule> | undefined;
  try {
    const server = header(selection.features, secret, hybrid?.ciphertext);
    const th = hash(transcript(init, server));
    const state = schedule(secret, init.ephemeral, th, hybrid?.secret);
    keys = state;
    const selected = structuredClone(selection);
    const encrypted = seal(state.s, zero, th, auth(identity, signatureInput("server", th), selected));
    state.s.fill(0);
    check(encrypted.length + 80 + (server.pq?.length ?? 0) <= 4096);
    const full = hash(th, encrypted);
    let active = true;
    const complete = once(({ finish, pins }: { finish: Bytes; pins: readonly Pin[] }) => {
      check(active);
      active = false;
      try {
        check(finish.length <= 4096);
        const remote = parse(open(state.c, zero, full, finish), false);
        verifyIdentity(remote.peer.key, signatureInput("client", full), remote.signature);
        const scopes = pinnedScopes(remote.peer, pins) & selected.scopes;
        return state.establish(remote.peer, scopes, selected.profiles);
      } catch (error) {
        state.destroy();
        throw error;
      }
    });
    return { reply: { ...server, auth: encrypted }, complete, cancel() {
      if (active) state.destroy();
      active = false;
    } };
  } catch (error) {
    keys?.destroy();
    throw error;
  } finally {
    secret.fill(0);
    hybrid?.secret.fill(0);
  }
}
