import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { checkNegotiation, CORE_NATIVE, ProfileId } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3CryptoError } from "./errors";
import { createNodeHybridKem } from "./node-kem";
import { createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes, verify } from "node:crypto";
import { CborReader, cborBytes, cborProfileMap, cborText, cborUint, cborUintMap } from "./cbor-mini";
import { type Bytes, check, equalSecret, fixed, hash, join, lp, once, u64 } from "./errors";
import { type Identity, type Peer, type Pin, pinnedScopes } from "./pairing-guard";
import { open, seal } from "./record-cipher";

export function x25519(secret: Bytes, point: Bytes): Buffer {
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

export function verifyIdentity(key: Bytes, data: Bytes, signature: Bytes): void {
  const publicKey = createPublicKey({ format: "der", type: "spki",
    key: join(Buffer.from("302a300506032b6570032100", "hex"), fixed(key)) });
  check(verify(null, data, publicKey, fixed(signature, 64)));
}

export interface Negotiation {
  features: bigint;
  profiles: ReadonlyMap<number, number>;
  scopes: bigint;
}

export interface HandshakeHeader {
  version: 3;
  ephemeral: Bytes;
  nonce: Bytes;
  features: bigint;
  pq?: Bytes;
}

export type ClientInit = HandshakeHeader & Negotiation;
export type ServerAccept = HandshakeHeader & { auth: Bytes };

export interface ClientFinish {
  auth: Bytes;
}

export interface ServerAuthPayload {
  peer: Peer;
  profiles: Map<number, number>;
  scopes: bigint;
  signature: Bytes;
}

export interface ClientAuthPayload {
  peer: Peer;
  signature: Bytes;
}

// Each exchange owns a fresh ML-KEM-768 key pair. Adapter secrets transfer
// to the schedule for wiping. The adapter destroys its own private key.
export interface HybridKem {
  generate(): { publicKey: Bytes; decapsulate(ciphertext: Bytes): Bytes; destroy(): void };
  encapsulate(key: Bytes): { ciphertext: Bytes; secret: Bytes };
}

const MAX_PRE_AUTH_BYTES = 4096;

function encodeFlight(entries: [number, Buffer][]): Buffer {
  const frame = cborUintMap(entries);
  check(frame.length <= MAX_PRE_AUTH_BYTES, "pre-auth frame too large");
  return frame;
}
const MAX_PEER_ID_BYTES = 128;

function header(features: bigint, secret: Bytes, pq?: Bytes): HandshakeHeader {
  const base = Buffer.alloc(32);
  base[0] = 9;
  return { version: 3, ephemeral: x25519(secret, base), nonce: randomBytes(32), features, pq };
}

export function canonicalProfiles(map: ReadonlyMap<number, number>): Buffer {
  check(map.size <= 512, "too many profiles");
  const bytes = Buffer.alloc(2 + map.size * 4);
  bytes.writeUInt16BE(map.size, 0);
  let offset = 2;
  for (const [id, version] of [...map].sort(([a], [b]) => a - b)) {
    check(Number.isInteger(id) && id > 0 && id <= 0xffff, "invalid profile id");
    check(Number.isInteger(version) && version > 0 && version <= 0xffff, "invalid profile version");
    bytes.writeUInt16BE(id, offset);
    bytes.writeUInt16BE(version, offset + 2);
    offset += 4;
  }
  return bytes;
}

// CanonicalTranscript_1_2 (PWF3 §3.2.4): authenticates protocol version,
// ephemeral keys, nonces, offered features, offered profiles, requested scopes,
// selected features, and optional PQ KEM artifacts.
export function transcript(client: ClientInit, server: HandshakeHeader): Buffer {
  check(client.version === 3 && server.version === 3);
  requireNative(client.features);
  requireNative(server.features);
  check((server.features & ~client.features) === 0n, "feature escalation");
  check(!!client.pq === !!server.pq, "hybrid mismatch");
  return join(
    "PWF3-transcript-v3\0",
    Buffer.from([3]),
    fixed(client.ephemeral),
    fixed(client.nonce),
    u64(client.features),
    canonicalProfiles(client.profiles),
    u64(client.scopes),
    fixed(server.ephemeral),
    fixed(server.nonce),
    u64(server.features),
    ...(client.pq && server.pq ? [lp(fixed(client.pq, 1184)), lp(fixed(server.pq, 1088))] : []),
  );
}

// ServerSigInput (PWF3 §3.2.4): binds th_12 AND the server's encrypted identity,
// selected_profiles, and granted_scopes under the server's long-term Ed25519 key.
export function serverSignatureInput(
  th12: Bytes,
  serverPeer: Peer,
  selectedProfiles: ReadonlyMap<number, number>,
  grantedScopes: bigint,
): Buffer {
  check(serverPeer.id.length > 0 && Buffer.byteLength(serverPeer.id, "utf8") <= MAX_PEER_ID_BYTES, "invalid peer id");
  return join(
    "PWF3-handshake-server-v3\0",
    fixed(th12),
    lp(serverPeer.id),
    fixed(serverPeer.key),
    canonicalProfiles(selectedProfiles),
    u64(grantedScopes),
  );
}

// ClientSigInput (PWF3 §3.2.4): binds th_full = SHA-256(th_12 || enc_server_auth)
// and the client's encrypted identity under the client's long-term Ed25519 key.
export function clientSignatureInput(thFull: Bytes, clientPeer: Peer): Buffer {
  check(clientPeer.id.length > 0 && Buffer.byteLength(clientPeer.id, "utf8") <= MAX_PEER_ID_BYTES, "invalid peer id");
  return join(
    "PWF3-handshake-client-v3\0",
    fixed(thFull),
    lp(clientPeer.id),
    fixed(clientPeer.key),
  );
}

// Keep only negotiated fields. Callers may pass richer objects and refresh
// their profile maps while a handshake is in flight.
function snapshotNegotiation({ features, scopes, profiles }: Negotiation) {
  check(profiles.size <= 512, "too many profiles");
  return { features, scopes, profiles: new Map(profiles) };
}

export class NegotiationError extends Pwf3CryptoError {
  constructor(readonly code: E) {
    super(code === E.ERR_UNSUPPORTED_VERSION ? "Unexpected federation auth response (CORE_NATIVE required)"
      : code === E.ERR_PEER_REVOKED ? "untrusted peer" : "invalid negotiation");
  }
}

function requireNative(features: bigint) {
  if (!(features & CORE_NATIVE)) throw new NegotiationError(E.ERR_UNSUPPORTED_VERSION);
}

function validateInit(init: ClientInit): void {
  requireNative(init.features);
  check(!(init.scopes & ~8191n));
  check(init.version === 3);
  fixed(init.ephemeral);
  fixed(init.nonce);
  check(init.profiles.size <= 512);
  if (init.pq !== undefined) fixed(init.pq, 1184);
  for (const [id, version] of init.profiles) {
    check(Number.isInteger(id) && id > 0 && id <= 0xffff);
    check(Number.isInteger(version) && version > 0 && version <= 0xffff);
  }
  encodeClientInit(init);
}

function validateSelection(offer: Negotiation, selection: Negotiation): void {
  const error = checkNegotiation(
    { coreFeatureBits: offer.features, profiles: offer.profiles },
    { coreFeatureBits: selection.features, profiles: selection.profiles },
    offer.scopes, selection.scopes,
  );
  if (error) throw new NegotiationError(error);
  for (const [id, version] of selection.profiles) {
    check(Number.isInteger(id) && id >= ProfileId.NAVIGATION && id <= ProfileId.CONNECT);
    check(Number.isInteger(version));
  }
}

// Interoperable 1-indexed Deterministic CBOR handshake wire encodings (PWF3 §3.2.4, §4.4).

export function encodeClientInit(init: ClientInit): Buffer {
  const entries: [number, Buffer][] = [
    [1, cborUint(init.version)],
    [2, cborBytes(fixed(init.ephemeral))],
    [3, cborBytes(fixed(init.nonce))],
    [4, cborUint(init.features)],
    [5, cborProfileMap(init.profiles)],
    [6, cborUint(init.scopes)],
  ];
  if (init.pq !== undefined) entries.push([7, cborBytes(fixed(init.pq, 1184))]);
  return encodeFlight(entries);
}

export function decodeClientInit(data: Bytes): ClientInit {
  check(data.length <= MAX_PRE_AUTH_BYTES, "pre-auth frame too large");
  const reader = new CborReader(Buffer.from(data));
  const count = reader.readMapHeader(7);
  check(count === 6 || count === 7, "invalid ClientInit field count");
  check(reader.readSmallUint(7) === 1);
  const version = reader.readSmallUint(0xff);
  check(version === 3, "unsupported version");
  check(reader.readSmallUint(7) === 2);
  const ephemeral = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(7) === 3);
  const nonce = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(7) === 4);
  const features = reader.readUint64();
  check(reader.readSmallUint(7) === 5);
  const profiles = reader.readProfileMap();
  check(reader.readSmallUint(7) === 6);
  const scopes = reader.readUint64();
  let pq: Buffer | undefined;
  if (count === 7) {
    check(reader.readSmallUint(7) === 7);
    pq = Buffer.from(fixed(reader.readBytes(1184), 1184));
  }
  reader.finish();
  return { version: 3, ephemeral, nonce, features, profiles, scopes, ...(pq ? { pq } : {}) };
}

export function encodeServerAccept(reply: ServerAccept): Buffer {
  const entries: [number, Buffer][] = [
    [1, cborUint(reply.version)],
    [2, cborBytes(fixed(reply.ephemeral))],
    [3, cborBytes(fixed(reply.nonce))],
    [4, cborUint(reply.features)],
    [5, cborBytes(reply.auth)],
  ];
  if (reply.pq !== undefined) entries.push([6, cborBytes(fixed(reply.pq, 1088))]);
  return encodeFlight(entries);
}

export function decodeServerAccept(data: Bytes): ServerAccept {
  check(data.length <= MAX_PRE_AUTH_BYTES, "pre-auth frame too large");
  const reader = new CborReader(Buffer.from(data));
  const count = reader.readMapHeader(6);
  check(count === 5 || count === 6, "invalid ServerAccept field count");
  check(reader.readSmallUint(6) === 1);
  const version = reader.readSmallUint(0xff);
  check(version === 3, "unsupported version");
  check(reader.readSmallUint(6) === 2);
  const ephemeral = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(6) === 3);
  const nonce = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(6) === 4);
  const features = reader.readUint64();
  check(reader.readSmallUint(6) === 5);
  const auth = reader.readBytes(MAX_PRE_AUTH_BYTES);
  let pq: Buffer | undefined;
  if (count === 6) {
    check(reader.readSmallUint(6) === 6);
    pq = Buffer.from(fixed(reader.readBytes(1088), 1088));
  }
  reader.finish();
  return { version: 3, ephemeral, nonce, features, auth, ...(pq ? { pq } : {}) };
}

export function encodeClientFinish(finish: ClientFinish): Buffer {
  return encodeFlight([[1, cborBytes(finish.auth)]]);
}

export function decodeClientFinish(data: Bytes): ClientFinish {
  check(data.length <= MAX_PRE_AUTH_BYTES, "pre-auth frame too large");
  const reader = new CborReader(Buffer.from(data));
  check(reader.readMapHeader(1) === 1, "invalid ClientFinish field count");
  check(reader.readSmallUint(1) === 1);
  const auth = reader.readBytes(MAX_PRE_AUTH_BYTES);
  reader.finish();
  return { auth };
}

// ServerAuthPayload: 1-indexed DetCBOR { 1: id tstr, 2: pk bstr[32], 3: selected_profiles map<u16,u16>, 4: granted_scopes uint, 5: sig_s bstr[64] }
export function encodeServerAuthPayload(payload: ServerAuthPayload): Buffer {
  check(payload.peer.id.length > 0 && Buffer.byteLength(payload.peer.id, "utf8") <= MAX_PEER_ID_BYTES, "invalid peer id");
  return cborUintMap([
    [1, cborText(payload.peer.id)],
    [2, cborBytes(fixed(payload.peer.key))],
    [3, cborProfileMap(payload.profiles)],
    [4, cborUint(payload.scopes)],
    [5, cborBytes(fixed(payload.signature, 64))],
  ]);
}

export function decodeServerAuthPayload(data: Bytes): ServerAuthPayload {
  const reader = new CborReader(Buffer.from(data));
  check(reader.readMapHeader(5) === 5, "invalid ServerAuthPayload field count");
  check(reader.readSmallUint(5) === 1);
  const id = reader.readText(MAX_PEER_ID_BYTES);
  check(id.length > 0, "empty peer id");
  check(reader.readSmallUint(5) === 2);
  const key = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(5) === 3);
  const profiles = reader.readProfileMap();
  check(reader.readSmallUint(5) === 4);
  const scopes = reader.readUint64();
  check(reader.readSmallUint(5) === 5);
  const signature = fixed(reader.readBytes(64), 64);
  reader.finish();
  return { peer: { id, key }, profiles, scopes, signature };
}

// ClientAuthPayload: 1-indexed DetCBOR { 1: id tstr, 2: pk bstr[32], 3: sig_c bstr[64] }
export function encodeClientAuthPayload(payload: ClientAuthPayload): Buffer {
  check(payload.peer.id.length > 0 && Buffer.byteLength(payload.peer.id, "utf8") <= MAX_PEER_ID_BYTES, "invalid peer id");
  return cborUintMap([
    [1, cborText(payload.peer.id)],
    [2, cborBytes(fixed(payload.peer.key))],
    [3, cborBytes(fixed(payload.signature, 64))],
  ]);
}

export function decodeClientAuthPayload(data: Bytes): ClientAuthPayload {
  const reader = new CborReader(Buffer.from(data));
  check(reader.readMapHeader(3) === 3, "invalid ClientAuthPayload field count");
  check(reader.readSmallUint(3) === 1);
  const id = reader.readText(MAX_PEER_ID_BYTES);
  check(id.length > 0, "empty peer id");
  check(reader.readSmallUint(3) === 2);
  const key = fixed(reader.readBytes(32), 32);
  check(reader.readSmallUint(3) === 3);
  const signature = fixed(reader.readBytes(64), 64);
  reader.finish();
  return { peer: { id, key }, signature };
}

export function deriveHandshakeKeys(dh: Bytes, th12: Bytes, kemSecret?: Bytes) {
  const ikm = kemSecret ? join(fixed(dh), fixed(kemSecret)) : Buffer.from(fixed(dh));
  try {
    const th = fixed(th12);
    const derive = (label: string) => Buffer.from(hkdfSync("sha256", ikm, th, join("PWF3-", label, "\0", th), 32));
    return {
      hsS2c: derive("hs-s2c"),
      hsC2s: derive("hs-c2s"),
      appC2s: derive("app-c2s"),
      appS2c: derive("app-s2c"),
      sessionBindingId: derive("session"),
    };
  } finally {
    ikm.fill(0);
  }
}

function schedule(secret: Bytes, remote: Bytes, th: Bytes, kem?: Bytes) {
  let dh: Buffer | undefined;
  try {
    dh = x25519(secret, remote);
    const derived = deriveHandshakeKeys(dh, th, kem);
    const { hsS2c: s, hsC2s: c, appC2s: c2s, appS2c: s2c, sessionBindingId } = derived;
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
    secret.fill(0);
    kem?.fill(0);
  }
}

const zero = Buffer.alloc(12);

export function initiate(identity: Identity, offer: Negotiation, pinned: Pin, kem: HybridKem | undefined = createNodeHybridKem()) {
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
    const offered = snapshotNegotiation(offer);
    init = { ...offered, ...header(offered.features, secret, hybrid?.publicKey) };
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
      requireNative(reply.features);
      encodeServerAccept(reply);
      const th = hash(transcript(saved, reply));
      keys = schedule(secret, reply.ephemeral, th, hybrid?.decapsulate(reply.pq!));
      const remote = decodeServerAuthPayload(open(keys.s, zero, th, reply.auth));
      verifyIdentity(
        remote.peer.key,
        serverSignatureInput(th, remote.peer, remote.profiles, remote.scopes),
        remote.signature,
      );
      pinnedScopes(remote.peer, [pinned]);
      validateSelection(saved, { features: reply.features, profiles: remote.profiles, scopes: remote.scopes });
      const full = hash(th, reply.auth);
      const sigC = identity.sign(clientSignatureInput(full, identity));
      const finish = seal(keys.c, zero, full, encodeClientAuthPayload({ peer: identity, signature: sigC }));
      encodeClientFinish({ auth: finish });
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

export function respond(identity: Identity, init: ClientInit, selection: Negotiation, kem: HybridKem | undefined = createNodeHybridKem()) {
  validateInit(init);
  const selected = snapshotNegotiation(selection);
  validateSelection(init, selected);
  check(!init.pq || kem, "hybrid mismatch");
  const hybrid = init.pq ? kem!.encapsulate(fixed(init.pq, 1184)) : undefined;
  const secret = randomBytes(32);
  let keys: ReturnType<typeof schedule> | undefined;
  try {
    const server = header(selected.features, secret, hybrid?.ciphertext);
    const th = hash(transcript(init, server));
    const state = schedule(secret, init.ephemeral, th, hybrid?.secret);
    keys = state;
    const sigS = identity.sign(serverSignatureInput(th, identity, selected.profiles, selected.scopes));
    const payload = encodeServerAuthPayload({
      peer: identity,
      profiles: selected.profiles,
      scopes: selected.scopes,
      signature: sigS,
    });
    const encrypted = seal(state.s, zero, th, payload);
    state.s.fill(0);
    const reply: ServerAccept = { ...server, auth: encrypted };
    encodeServerAccept(reply);
    const full = hash(th, encrypted);
    let active = true;
    const complete = once(({ finish, pins, observePairing }: {
      finish: Bytes; pins: readonly Pin[]; observePairing?: (peer: Peer) => void;
    }) => {
      check(active);
      active = false;
      try {
        encodeClientFinish({ auth: finish });
        const remote = decodeClientAuthPayload(open(state.c, zero, full, finish));
        verifyIdentity(remote.peer.key, clientSignatureInput(full, remote.peer), remote.signature);
        // A signed pairing request can notify the local owner but never
        // establish a session. Approval takes effect on a fresh handshake.
        if (observePairing && remote.peer.id.startsWith("pair-")) {
          observePairing(remote.peer);
          check(false, "pairing requires a new connection");
        }
        // This peer has proved which key it holds. Tell it that the key is
        // not, or no longer, accepted, so it can drop what it kept.
        let pinned: bigint;
        try { pinned = pinnedScopes(remote.peer, pins); }
        catch { throw new NegotiationError(E.ERR_PEER_REVOKED); }
        const scopes = pinned & selected.scopes;
        return {
          ...state.establish(remote.peer, scopes, selected.profiles),
          grantRenewRequired: scopes !== selected.scopes,
        };
      } catch (error) {
        state.destroy();
        throw error;
      }
    });
    return { reply, complete, cancel() {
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
