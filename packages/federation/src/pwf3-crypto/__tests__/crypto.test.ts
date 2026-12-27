import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import * as crypto from "../index";
import * as primitives from "../errors";

const fill = (byte: number) => Buffer.alloc(32, byte);
const hex = (data: string) => Buffer.from(data, "hex");
const hostSeed = hex("302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const viewerSeed = hex("302e020100300506032b6570042204204ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");

function identity(id: string, privateKey: KeyObject = generateKeyPairSync("ed25519").privateKey, name = "Mac Studio") {
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 15n, name,
    sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const host = identity("peer-host-01", createPrivateKey({ key: hostSeed, format: "der", type: "pkcs8" }), "Mac Studio");
const viewer = identity("peer-viewer-01", createPrivateKey({ key: viewerSeed, format: "der", type: "pkcs8" }), "MacBook Pro");
const offer = { features: 287n, scopes: 15n, profiles: new Map([[1, 1], [2, 3]]) };
const selection = { features: 271n, scopes: 7n, profiles: new Map([[1, 1], [2, 2]]) };

it("constant-time Elligator 2 matches exact GF(2^255-19) mathematical oracle across edge and random inputs", () => {
  const p = (1n << 255n) - 19n;
  const a = 486662n;
  function refPow(base: bigint, exp: bigint): bigint {
    let result = 1n;
    for (let i = exp; i > 0n; i >>= 1n) {
      if (i & 1n) result = (result * base) % p;
      base = (base * base) % p;
    }
    return result;
  }
  function refElligator2(rep: Uint8Array): Buffer {
    const copy = Buffer.from(rep);
    copy[31] = copy.readUInt8(31) & 0x7f;
    const r = BigInt("0x" + copy.reverse().toString("hex"));
    const v = ((p - a) * refPow((1n + 2n * r * r) % p, p - 2n)) % p;
    const eps = refPow((v * v * (v + a) + v) % p, (p - 1n) / 2n);
    const x = (eps * v + (eps + p - 1n) * (a / 2n)) % p;
    return Buffer.from(x.toString(16).padStart(64, "0"), "hex").reverse();
  }

  for (const edge of [
    Buffer.alloc(32, 0),
    hex("01" + "00".repeat(31)),
    hex("ec" + "ff".repeat(30) + "7f"),
    hex("ed" + "ff".repeat(30) + "7f"),
    Buffer.alloc(32, 0xff),
  ]) {
    expect(crypto.elligator2MapToCurve(edge)).toEqual(refElligator2(edge));
  }

  fc.assert(fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), rep => {
    expect(crypto.elligator2MapToCurve(rep)).toEqual(refElligator2(rep));
  }), { numRuns: 100 });
});

it("keeps the original offer when profiles refresh before serialization", () => {
  const profiles = new Map(offer.profiles);
  const client = crypto.initiate(viewer, { ...offer, profiles }, host);
  try {
    profiles.clear();
    const wire = crypto.decodeClientInit(crypto.encodeClientInit(client.init));
    expect(wire.profiles).toEqual(offer.profiles);
  } finally {
    client.cancel();
  }
});

it("does not traverse unrelated peer rows on reconnect", () => {
  let visits = 0;
  const peers = [{ get id() { visits++; return "other"; } }];
  const offered = { ...offer, peers };
  const selected = { ...selection, peers, profiles: new Map(selection.profiles) };
  const client = crypto.initiate(viewer, offered, host);
  const server = crypto.respond(host, client.init, selected);
  selected.profiles.clear();
  const { finish, session } = client.accept(server.reply);
  const accepted = server.complete({ finish, pins: [viewer] });
  try {
    expect(accepted.profiles).toEqual(selection.profiles);
    expect(session.profiles).toEqual(accepted.profiles);
    expect(visits).toBe(0);
  } finally {
    session.zeroize();
    accepted.zeroize();
  }
});

it("authenticates both identities, permits legitimate version narrowing, and flags GRANT_RENEW on pin narrowing", () => {
  const client = crypto.initiate(viewer, offer, host);
  const server = crypto.respond(host, client.init, selection);
  const { finish, session } = client.accept(server.reply);
  expect(Buffer.from(server.reply.auth).includes(host.key)).toBe(false);
  expect(finish.includes(viewer.key)).toBe(false);
  expect(session.profiles).toEqual(new Map([[1, 1], [2, 2]]));
  expect(session.scopes).toBe(7n);
  const accepted = server.complete({ finish, pins: [{ ...viewer, scopes: 1n }] });
  expect(accepted.scopes).toBe(1n);
  expect(accepted.grantRenewRequired).toBe(true);
  expect(accepted.c2s).toEqual(session.c2s);
  expect(accepted.s2c).toEqual(session.s2c);
  expect(accepted.c2s).not.toEqual(session.s2c);
  expect(accepted.sessionBindingId).toEqual(session.sessionBindingId);
  expect(() => client.accept(server.reply)).toThrow();
  session.zeroize();
  expect(session.c2s).toEqual(fill(0));
  expect(session.s2c).toEqual(fill(0));
});

it("rejects active MITM narrowing of offered profiles or requested scopes in Flight 1", () => {
  // Narrowing Flight 1 offered profiles (dropping profile 2 or downgrading its version)
  for (const narrowedOffer of [
    { profiles: new Map([[1, 1]]) },
    { profiles: new Map([[1, 1], [2, 1]]) },
    { scopes: 1n },
  ]) {
    const client = crypto.initiate(viewer, offer, host);
    const tamperedInit: crypto.ClientInit = { ...client.init, ...narrowedOffer };
    const narrowedSelection = {
      features: selection.features,
      profiles: tamperedInit.profiles,
      scopes: tamperedInit.scopes,
    };
    const server = crypto.respond(host, tamperedInit, narrowedSelection);
    expect(() => client.accept(server.reply)).toThrow();
    server.cancel();
  }
});

it("rejects server auth tampering of selected_profiles or granted_scopes via ServerSigInput", () => {
  const th12 = fill(0x42);
  const sig = host.sign(crypto.serverSignatureInput(th12, host, new Map([[1, 1], [2, 2]]), 7n));
  expect(() => crypto.verifyIdentity(
    host.key,
    crypto.serverSignatureInput(th12, host, new Map([[1, 1]]), 7n),
    sig,
  )).toThrow();
  expect(() => crypto.verifyIdentity(
    host.key,
    crypto.serverSignatureInput(th12, host, new Map([[1, 1], [2, 2]]), 3n),
    sig,
  )).toThrow();
});

it("bounds each encoded handshake flight including its CBOR headers", () => {
  const common = { version: 3 as const, ephemeral: fill(1), nonce: fill(2), features: 0n };
  const profiles = new Map<number, number>();
  for (let id = 256; id < 768; id++) profiles.set(id, 256);
  const init = { ...common, profiles, scopes: 0n, pq: Buffer.alloc(1184) };
  expect(() => crypto.encodeClientInit(init)).toThrow("pre-auth frame too large");

  const accept = { ...common, auth: Buffer.alloc(4096 - 79) };
  const reply = crypto.encodeServerAccept(accept);
  expect(reply.length).toBe(4096);
  expect(crypto.decodeServerAccept(reply)).toEqual(accept);
  expect(() => crypto.encodeServerAccept({ ...common, auth: Buffer.alloc(4018) })).toThrow("pre-auth frame too large");

  const finish = { auth: Buffer.alloc(4096 - 5) };
  const last = crypto.encodeClientFinish(finish);
  expect(last.length).toBe(4096);
  expect(crypto.decodeClientFinish(last)).toEqual(finish);
  expect(() => crypto.encodeClientFinish({ auth: Buffer.alloc(4092) })).toThrow("pre-auth frame too large");
});

it("wipes both HKDF outputs when CPace signing fails", () => {
  const code = crypto.newCode();
  const signer = { ...viewer, sign: () => { throw new Error("signing failed"); } };
  const client = crypto.startCpace("viewer", signer, code, fill(4), host, viewer);
  const server = crypto.startCpace("host", host, code, fill(4), host, viewer);
  const from = vi.spyOn(Buffer, "from");
  try {
    expect(() => client.exchange(server.share)).toThrow("signing failed");
    // hkdfSync returns ArrayBuffers shared with the derived key Buffers.
    const keys = from.mock.calls.map(([source]: [unknown, ...unknown[]]) => source)
      .filter((source): source is ArrayBuffer => source instanceof ArrayBuffer && source.byteLength === 32).slice(-2);
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(new Uint8Array(key)).toEqual(new Uint8Array(32));
  } finally {
    from.mockRestore();
    client.cancel();
    server.cancel();
  }
});

it("rejects non-canonical CBOR handshake encodings (0-indexed keys, unsorted profiles, non-minimal lengths, trailing bytes)", () => {
  const validAuth = crypto.encodeClientAuthPayload({ peer: viewer, signature: Buffer.alloc(64, 1) });
  // Trailing byte
  expect(() => crypto.decodeClientAuthPayload(Buffer.concat([validAuth, Buffer.from([0])]))).toThrow();
  // Legacy 0-indexed map keys
  const zeroIndexed = Buffer.from(validAuth);
  zeroIndexed[1] = 0;
  expect(() => crypto.decodeClientAuthPayload(zeroIndexed)).toThrow();
  expect(crypto.decodeClientAuthPayload(validAuth).peer.id).toBe(viewer.id);
  const length = Buffer.byteLength(viewer.id);
  expect(validAuth[2]).toBe(0x60 | length);
  const nonMinimal = Buffer.concat([validAuth.subarray(0, 2), Buffer.from([0x78, length]), validAuth.subarray(3)]);
  expect(() => crypto.decodeClientAuthPayload(nonMinimal)).toThrow("non-canonical CBOR length");
  // Unsorted profile map inside ClientInit
  const client = crypto.initiate(viewer, offer, host);
  const encoded = crypto.encodeClientInit(client.init);
  client.cancel();
  // Swap [1:1, 2:3] (01 01 02 03) -> [2:3, 1:1] (02 03 01 01)
  const idx = encoded.indexOf(hex("a201010203"));
  expect(idx).toBeGreaterThan(0);
  const zeroProfile = Buffer.from(encoded);
  zeroProfile[idx + 1] = 0;
  expect(() => crypto.decodeClientInit(zeroProfile)).toThrow();
  expect(() => crypto.encodeClientInit({ ...client.init, profiles: new Map([[0, 1]]) })).toThrow();
  const unsorted = Buffer.from(encoded);
  hex("a202030101").copy(unsorted, idx);
  expect(() => crypto.decodeClientInit(unsorted)).toThrow();
});

it("rejects wrong pins, revoked peers, tampered auth, low order points and escalations", () => {
  const client = crypto.initiate(viewer, offer, viewer);
  const server = crypto.respond(host, client.init, selection);
  expect(() => client.accept(server.reply)).toThrow();
  expect(() => crypto.pinnedScopes(viewer, [{ ...viewer, revoked: true }])).toThrow();
  expect(() => crypto.respond(host, { ...client.init, ephemeral: fill(0) }, selection)).toThrow();
  for (const changes of [
    { scopes: 16n },
    { features: 288n },
    { profiles: new Map([[2, 4]]) },
    { profiles: new Map([[9, 1]]) },
  ]) {
    expect(() => crypto.respond(host, client.init, { ...selection, ...changes })).toThrow();
  }
  const honest = crypto.initiate(viewer, offer, host);
  const reply = crypto.respond(host, honest.init, selection).reply;
  reply.auth[0] = reply.auth[0]! ^ 1;
  expect(() => honest.accept(reply)).toThrow();
});

it("uses mutual role-separated one-shot CPace proofs and rejects wrong passwords or reflected signatures", () => {
  const code = crypto.newCode();
  for (const match of [true, false]) {
    const a = crypto.startCpace("viewer", viewer, code, fill(4), host, viewer);
    const b = crypto.startCpace("host", host, match ? code : code + "A", fill(4), host, viewer);
    const x = a.exchange(b.share);
    const y = b.exchange(a.share);
    if (match) expect(x.verify(y.signature)).toEqual(y.verify(x.signature));
    else expect(() => x.verify(y.signature)).toThrow();
    expect(() => a.exchange(b.share)).toThrow();
    expect(() => x.verify(y.signature)).toThrow();
  }

  // Role-separated confirmation prevents signature reflection
  const digest = fill(9);
  const hostSig = host.sign(crypto.cpaceConfirmInput("host", digest));
  expect(() => crypto.verifyIdentity(host.key, crypto.cpaceConfirmInput("viewer", digest), hostSig)).toThrow();
});

it("consumes challenges even on commitment mismatch", () => {
  const a = crypto.commitSas(viewer);
  const b = crypto.challengeSas(host, viewer, a.commitment);
  const c = crypto.challengeSas(host, viewer, a.commitment);
  const result = a.reveal(b.challenge);
  expect(b.verify(result.nonce)).toEqual(result.display);
  expect(() => c.verify(fill(0))).toThrow();
  expect(() => c.verify(result.nonce)).toThrow();
});

it("keeps codes in fragments and rejects browser and forwarded requests", () => {
  const params = { peer: host.id, name: host.name, ep: "wss://host", code: crypto.newCode() };
  const uri = crypto.pairingUri(params);
  expect(crypto.parsePairingUri(uri)).toEqual(params);
  for (const key of ["code", "%63ode", "CODE"]) {
    expect(() => crypto.parsePairingUri(uri.replace("#", "&" + key + "=secret#"))).toThrow();
  }
  for (const headers of [{ Host: "host", Origin: "null" }, { Host: "other" },
    { Host: "host", "X-Forwarded-For": "x" }, {}]) {
    expect(() => crypto.checkPairingHeaders(headers, ["host"])).toThrow();
  }
});

it("limits per source, global traffic and outstanding prompts independently", () => {
  let time = 0;
  const limiter = new crypto.PairingLimiter(() => time);
  for (let i = 0; i < 20; i++) limiter.admit(String(i % 4), i < 4);
  expect(() => limiter.admit("new")).toThrow();
  time = 60000;
  expect(() => limiter.admit("new", true)).toThrow();
  for (let i = 0; i < 5; i++) limiter.admit("new");
  expect(() => limiter.admit("new")).toThrow();
});

it("models authenticated delivery as a set within 128 of the high watermark", () => {
  const sender = new crypto.RecordCipher(fill(1), "send");
  const frames = Array.from({ length: 160 }, (_, n) => sender.send(Buffer.from([n]))[0]!);
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 159 })), order => {
    const reader = new crypto.RecordCipher(fill(1), "receive");
    const seen = new Set<number>();
    let high = -1;
    for (const n of order) {
      const frame = frames[n]!;
      if (seen.has(n) || high - n >= 128) {
        expect(() => reader.receive(frame)).toThrow();
      } else {
        expect(reader.receive(frame).readUInt8()).toBe(n);
        high = Math.max(high, n);
        seen.add(n);
      }
    }
  }), { numRuns: 30 });
});

it("authenticates before advancing and rekeys after one hour", () => {
  let time = 0;
  const writer = new crypto.RecordCipher(fill(3), "send", () => time);
  const reader = new crypto.RecordCipher(fill(3), "receive");
  expect(() => writer.send(Buffer.alloc(65536))).toThrow();
  const record = writer.send(Buffer.alloc(65535))[0]!;
  const bad = Buffer.from(record);
  bad[bad.length - 1] = bad.readUInt8(bad.length - 1) ^ 1;
  expect(() => reader.receive(bad)).toThrow();
  const sized = crypto.sizedRecord(record);
  expect(reader.receiveSized(sized.counter, sized.frame).length).toBe(65535);
  time = 3600000;
  const records = writer.send(fill(8), fill(7));
  expect(reader.receive(records[0]!)).toEqual(fill(7));
  reader.acceptKeyUpdate();
  expect(reader.receive(records[1]!)).toEqual(fill(8));
  writer.zeroize();
  expect(() => writer.send(fill(1))).toThrow();
  expect(crypto.updateDue(2 ** 24 - 1, 0)).toBe(false);
  expect(crypto.updateDue(2 ** 24, 0)).toBe(true);
  expect(() => crypto.updateDue(2 ** 32, 0)).toThrow();
  bad.writeBigUInt64BE(2n ** 32n);
  expect(() => reader.receive(bad)).toThrow("ceiling");
});

it("consumes hybrid adapter secrets and binds the ciphertext to both sessions", () => {
  const a = fill(7);
  const b = fill(7);
  let destroyed = false;
  const kem = {
    generate: () => ({
      publicKey: Buffer.alloc(1184),
      decapsulate: () => a,
      destroy: () => { destroyed = true; },
    }),
    encapsulate: () => ({ ciphertext: Buffer.alloc(1088), secret: b }),
  };
  const client = crypto.initiate(viewer, offer, host, kem);
  const server = crypto.respond(host, client.init, selection, kem);
  const { finish, session } = client.accept(server.reply);
  expect(server.complete({ finish, pins: [viewer] }).c2s).toEqual(session.c2s);
  expect(a).toEqual(fill(0));
  expect(b).toEqual(fill(0));
  expect(destroyed).toBe(true);
});

it("rejects selections that exceed the original offer even if modified in transit", () => {
  for (const changes of [{ features: 288n }, { scopes: 32n }, { profiles: new Map([[3, 1]]) }]) {
    const client = crypto.initiate(viewer, offer, host);
    const server = crypto.respond(host, { ...client.init, ...changes }, { ...selection, ...changes });
    expect(() => client.accept(server.reply)).toThrow();
    server.cancel();
  }
});

it("retires the old epoch key at the record threshold and refuses the ceiling", () => {
  const writer = new crypto.RecordCipher(fill(8), "send");
  const retired = writer["key"];
  writer["count"] = 2 ** 24;
  expect(writer.send(fill(3), fill(7))).toHaveLength(2);
  expect(retired).toEqual(fill(0));
  writer["count"] = 2 ** 32;
  expect(() => writer.send(fill(1), fill(7))).toThrow("ceiling");
  writer.zeroize();
  expect(writer["key"]).toEqual(fill(0));
});

it("leaves no live hybrid allocation when initiation rejects an offer", () => {
  let live = 0;
  const kem = {
    generate() {
      live++;
      return {
        publicKey: Buffer.alloc(1184),
        decapsulate: () => fill(7),
        destroy() { live--; },
      };
    },
    encapsulate: () => ({ ciphertext: Buffer.alloc(1088), secret: fill(7) }),
  };
  const profiles = new Map<number, number>();
  for (let i = 0; i < 513; i++) profiles.set(i, 1);
  expect(() => crypto.initiate(viewer, { ...offer, profiles }, host, kem)).toThrow();
  expect(live).toBe(0);
});

it("leaves no length-prefixed copy of the CPace secret after exchange", () => {
  const code = crypto.newCode();
  const client = crypto.startCpace("viewer", viewer, code, fill(4), host, viewer);
  const server = crypto.startCpace("host", host, code, fill(4), host, viewer);
  const concat = vi.spyOn(Buffer, "concat");
  try {
    client.exchange(server.share);
    for (const [parts] of concat.mock.calls) {
      if (parts.length === 2 && parts[0]?.[0] === 32 && parts[1]?.length === 32) {
        expect(parts[1].every(byte => byte === 0)).toBe(false);
      }
    }
  } finally {
    concat.mockRestore();
    client.cancel();
    server.cancel();
  }
});

it("reuses unchanged pin digests across reconnects while checking live policy", () => {
  const pin: crypto.Pin = { ...viewer };
  const pins = [pin, { ...host }];
  const digest = vi.spyOn(primitives, "hash");
  try {
    expect(crypto.pinnedScopes(viewer, pins)).toBe(15n);
    pin.scopes = 1n;
    expect(crypto.pinnedScopes(viewer, pins)).toBe(1n);
    pin.revoked = true;
    expect(() => crypto.pinnedScopes(viewer, pins)).toThrow("untrusted peer");
    pin.revoked = false;
    pin.id = "renamed";
    expect(() => crypto.pinnedScopes(viewer, pins)).toThrow("untrusted peer");
    expect(digest).toHaveBeenCalledTimes(7);
  } finally {
    digest.mockRestore();
  }
});

it("rejects out-of-range profiles even when the server selects none", () => {
  const client = crypto.initiate(viewer, offer, host);
  for (const invalid of [-1, 0.5, 65536]) {
    for (const profiles of [new Map([[invalid, 1]]), new Map([[1, invalid]])]) {
      expect(() => crypto.initiate(viewer, { ...offer, profiles }, host)).toThrow();
      expect(() => crypto.respond(host, { ...client.init, profiles },
        { ...selection, profiles: new Map() })).toThrow();
    }
  }
  client.cancel();
});

it("binds both native KEM flights within the pre-auth budget and rejects any downgrade", () => {
  for (const change of ["none", "replace key", "strip key", "alter ciphertext", "strip ciphertext"]) {
    const client = crypto.initiate(viewer, offer, host);
    expect(client.init.pq).toHaveLength(1184);
    const wire = crypto.encodeClientInit(client.init);
    expect(wire.length).toBeLessThan(4096);
    const init = crypto.decodeClientInit(wire);
    if (change === "strip key") delete init.pq;
    if (change === "replace key") {
      const other = crypto.initiate(viewer, offer, host);
      init.pq = other.init.pq;
      other.cancel();
    }
    const server = crypto.respond(host, init, selection);
    const bytes = crypto.encodeServerAccept(server.reply);
    expect(bytes.length).toBeLessThan(4096);
    const reply = crypto.decodeServerAccept(bytes);
    if (change !== "strip key") expect(reply.pq).toHaveLength(1088);
    if (change === "strip ciphertext") delete reply.pq;
    if (change === "alter ciphertext") reply.pq![0] ^= 1;
    if (change === "none") {
      const { finish, session } = client.accept(reply);
      const remote = server.complete({ finish, pins: [viewer] });
      expect(remote.c2s).toEqual(session.c2s);
      expect(remote.s2c).toEqual(session.s2c);
      remote.zeroize();
      session.zeroize();
    } else {
      expect(() => client.accept(reply)).toThrow();
      server.cancel();
    }
  }
});

it("ignores future offers but never selects reserved bits, unknown profiles or version zero", () => {
  const profiles = new Map([[1, 1], [12, 1], [13, 1], [14, 1]]);
  const base = Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_ZSTD;
  const bulk = base | Pwf3CoreFeature.CORE_BULK_WINDOW;
  const reserved = 1n << 63n;
  const client = crypto.initiate(viewer, { ...offer, profiles, features: bulk | reserved }, host);
  try {
    const allowed = { ...selection, profiles: new Map([[12, 1], [13, 1]]), features: base };
    crypto.respond(host, client.init, allowed).cancel();
    crypto.respond(host, client.init, { ...allowed, features: bulk }).cancel();
    for (const change of [
      { features: bulk | reserved }, { profiles: new Map([[14, 1]]) }, { profiles: new Map([[1, 0]]) },
    ]) expect(() => crypto.respond(host, client.init, { ...allowed, ...change })).toThrow();
  } finally {
    client.cancel();
  }
});
