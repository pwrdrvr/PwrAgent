import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import * as crypto from "../index";
import { hash } from "../errors";
import * as primitives from "../errors";
import { seal } from "../record-cipher";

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
const offer = { features: 31n, scopes: 15n, profiles: new Map([[1, 1], [2, 3]]) };
const selection = { features: 15n, scopes: 7n, profiles: new Map([[1, 1], [2, 2]]) };

const VECTOR_FILE = resolve(import.meta.dirname, "../../../test-vectors/pwf3-crypto-vectors.hex");
const ORACLE_SCRIPT = resolve(import.meta.dirname, "../../../test-vectors/verify_pwf3_crypto_vectors.py");

function loadVectors(): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const line of readFileSync(VECTOR_FILE, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [name, data] = line.split(/\s+/);
    out.set(name!, hex(data!));
  }
  return out;
}

it("verifies all 43 cross-implementation crypto vectors against TypeScript and independent Python/OpenSSL oracle", () => {
  const vectors = loadVectors();
  expect(vectors.size).toBe(43);

  // Vector 7: SIGMA-I full reconciled transcript, CBOR, HKDF, Ed25519 & AEAD
  const basepoint = Buffer.alloc(32);
  basepoint[0] = 9;
  const eCSk = fill(0x11);
  const eSSk = fill(0x22);
  const eC = crypto.x25519(eCSk, basepoint);
  const eS = crypto.x25519(eSSk, basepoint);
  const nC = fill(0x33);
  const nS = fill(0x44);

  expect(eC).toEqual(vectors.get("7.e_c"));
  expect(eS).toEqual(vectors.get("7.e_s"));

  const clientInit: crypto.ClientInit = {
    version: 3,
    ephemeral: eC,
    nonce: nC,
    features: 0x1fn,
    profiles: new Map([[1, 1], [2, 3]]),
    scopes: 0x0fn,
  };
  const clientInitCbor = crypto.encodeClientInit(clientInit);
  expect(clientInitCbor).toEqual(vectors.get("7.client_init_cbor"));
  expect(crypto.decodeClientInit(clientInitCbor)).toEqual(clientInit);

  const serverHeader: crypto.HandshakeHeader = {
    version: 3,
    ephemeral: eS,
    nonce: nS,
    features: 0x0fn,
  };
  const t12 = crypto.transcript(clientInit, serverHeader);
  expect(t12).toEqual(vectors.get("7.transcript_1_2"));
  const th12 = hash(t12);
  expect(th12).toEqual(vectors.get("7.th_12"));

  const dh = crypto.x25519(eCSk, eS);
  expect(dh).toEqual(vectors.get("7.dh"));
  const keys = crypto.deriveHandshakeKeys(dh, th12);
  expect(keys.hsS2c).toEqual(vectors.get("7.k_hs_s2c"));
  expect(keys.hsC2s).toEqual(vectors.get("7.k_hs_c2s"));
  expect(keys.appC2s).toEqual(vectors.get("7.k_app_c2s"));
  expect(keys.appS2c).toEqual(vectors.get("7.k_app_s2c"));
  expect(keys.sessionBindingId).toEqual(vectors.get("7.session_id"));

  const selectedProfiles = new Map([[1, 1], [2, 2]]);
  const sigS = host.sign(crypto.serverSignatureInput(th12, host, selectedProfiles, 0x07n));
  expect(sigS).toEqual(vectors.get("7.sig_s"));
  crypto.verifyIdentity(host.key, crypto.serverSignatureInput(th12, host, selectedProfiles, 0x07n), sigS);

  const serverAuthCbor = crypto.encodeServerAuthPayload({
    peer: host,
    profiles: selectedProfiles,
    scopes: 0x07n,
    signature: sigS,
  });
  expect(serverAuthCbor).toEqual(vectors.get("7.server_auth_cbor"));
  expect(crypto.decodeServerAuthPayload(serverAuthCbor)).toEqual({
    peer: { id: host.id, key: host.key },
    profiles: selectedProfiles,
    scopes: 0x07n,
    signature: sigS,
  });

  const zeroNonce = Buffer.alloc(12);
  const encServerAuth = seal(keys.hsS2c, zeroNonce, th12, serverAuthCbor);
  expect(encServerAuth).toEqual(vectors.get("7.enc_server_auth"));

  const serverAccept: crypto.ServerAccept = { ...serverHeader, auth: encServerAuth };
  const serverAcceptCbor = crypto.encodeServerAccept(serverAccept);
  expect(serverAcceptCbor).toEqual(vectors.get("7.server_accept_cbor"));
  expect(crypto.decodeServerAccept(serverAcceptCbor)).toEqual(serverAccept);

  const thFull = hash(th12, encServerAuth);
  expect(thFull).toEqual(vectors.get("7.th_full"));

  const sigC = viewer.sign(crypto.clientSignatureInput(thFull, viewer));
  expect(sigC).toEqual(vectors.get("7.sig_c"));
  crypto.verifyIdentity(viewer.key, crypto.clientSignatureInput(thFull, viewer), sigC);

  const clientAuthCbor = crypto.encodeClientAuthPayload({ peer: viewer, signature: sigC });
  expect(clientAuthCbor).toEqual(vectors.get("7.client_auth_cbor"));
  expect(crypto.decodeClientAuthPayload(clientAuthCbor)).toEqual({
    peer: { id: viewer.id, key: viewer.key },
    signature: sigC,
  });

  const encClientAuth = seal(keys.hsC2s, zeroNonce, thFull, clientAuthCbor);
  expect(encClientAuth).toEqual(vectors.get("7.enc_client_auth"));

  const clientFinishCbor = crypto.encodeClientFinish({ auth: encClientAuth });
  expect(clientFinishCbor).toEqual(vectors.get("7.client_finish_cbor"));
  expect(crypto.decodeClientFinish(clientFinishCbor)).toEqual({ auth: encClientAuth });

  // Vector 8: CPace255 (draft-irtf-cfrg-cpace-17)
  expect(crypto.generator(
    Buffer.from("Password"),
    hex("6f630b425f726573706f6e6465720b415f696e69746961746f72"),
    hex("7e4b4791d6a8ef019b936c79fb7f2c57"),
  )).toEqual(vectors.get("8.cpace_b11_g"));

  const adHost = crypto.associatedData("host", { ...host, scopes: 0x3fn });
  const adViewer = crypto.associatedData("viewer", { ...viewer, scopes: 0x0fn });
  expect(adHost).toEqual(vectors.get("8.ad_host"));
  expect(hash(adHost)).toEqual(vectors.get("8.ad_host_hash"));
  expect(adViewer).toEqual(vectors.get("8.ad_viewer"));
  expect(hash(adViewer)).toEqual(vectors.get("8.ad_viewer_hash"));

  const ci = crypto.cpaceContext(viewer.id, host.id);
  expect(ci).toEqual(vectors.get("8.ci"));
  const sid = Buffer.alloc(16, 0xaa);
  const g = crypto.generator(Buffer.from("ABCDEFGHJKMNPQRS"), ci, sid);
  expect(g).toEqual(vectors.get("8.g"));
  const ya = crypto.x25519(fill(0x31), g);
  const yb = crypto.x25519(fill(0x42), g);
  const k = crypto.x25519(fill(0x31), yb);
  expect(ya).toEqual(vectors.get("8.ya"));
  expect(yb).toEqual(vectors.get("8.yb"));
  expect(k).toEqual(vectors.get("8.k"));
  const isk = crypto.cpaceIsk(sid, k, ya, adViewer, yb, adHost);
  expect(isk).toEqual(vectors.get("8.isk"));
  const confirmDigest = crypto.cpaceConfirmDigest(isk, adHost, adViewer);
  expect(confirmDigest).toEqual(vectors.get("8.confirm_digest"));
  expect(host.sign(crypto.cpaceConfirmInput("host", confirmDigest))).toEqual(vectors.get("8.sig_host"));
  expect(viewer.sign(crypto.cpaceConfirmInput("viewer", confirmDigest))).toEqual(vectors.get("8.sig_viewer"));
  const derived = crypto.cpaceDeriveKeys(isk, sid);
  expect(derived.confirmationKey).toEqual(vectors.get("8.confirm_key"));
  expect(derived.enrollmentKey).toEqual(vectors.get("8.enrollment_key"));

  // Vector 9: Nearby Commit-Reveal SAS
  expect(crypto.sasCommitment(fill(0x55), fill(0x66))).toEqual(vectors.get("9.commitment"));
  const sasResult = crypto.sas(host, { ...viewer, key: fill(0x55) }, fill(0x77), fill(0x66));
  expect(sasResult.digest).toEqual(vectors.get("9.sas_digest"));
  expect(sasResult.code).toBe(vectors.get("9.sas_code_utf8")!.toString("utf8"));
  expect(sasResult.words.join(" ")).toBe(vectors.get("9.sas_words_utf8")!.toString("utf8"));
  expect(sasResult.words).toEqual(["cepeba", "vajeva", "gunafo", "somuce"]);
  expect(new Set(crypto.SAS_SYLLABLES).size).toBe(16);

  // Vector 10: Dormer-style RecordCipher epoch 0 & epoch 1 HKDF rekey
  let now = 0;
  const sender = new crypto.RecordCipher(keys.appC2s, "send", () => now);
  const receiver = new crypto.RecordCipher(keys.appC2s, "receive", () => now);
  const rec0 = sender.send(Buffer.from("pwf3-record-epoch-0"))[0]!;
  expect(rec0).toEqual(vectors.get("10.record_epoch_0"));
  expect(receiver.receive(rec0).toString("utf8")).toBe("pwf3-record-epoch-0");
  now = 3600000;
  const [updateRec, rec1] = sender.send(Buffer.from("pwf3-record-epoch-1"), Buffer.from("rekey"));
  expect(receiver.receive(updateRec!).toString("utf8")).toBe("rekey");
  receiver.acceptKeyUpdate();
  expect(sender["key"]).toEqual(vectors.get("10.rekey_epoch_1"));
  expect(rec1).toEqual(vectors.get("10.record_epoch_1"));
  expect(receiver.receive(rec1!).toString("utf8")).toBe("pwf3-record-epoch-1");

  // Run independent pure-Python 3 cross-implementation oracle
  const pythonBin = process.platform === "win32" ? "python" : "python3";
  const output = execFileSync(pythonBin, [ORACLE_SCRIPT], { encoding: "utf8" });
  expect(output).toContain("Verified all 43 PWF3 cross-implementation crypto vectors");
});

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

it("rejects non-canonical CBOR handshake encodings (0-indexed keys, unsorted profiles, non-minimal lengths, trailing bytes)", () => {
  const validAuth = crypto.encodeClientAuthPayload({ peer: viewer, signature: Buffer.alloc(64, 1) });
  // Trailing byte
  expect(() => crypto.decodeClientAuthPayload(Buffer.concat([validAuth, Buffer.from([0])]))).toThrow();
  // Legacy 0-indexed map keys
  const zeroIndexed = Buffer.from(validAuth);
  zeroIndexed[1] = 0;
  expect(() => crypto.decodeClientAuthPayload(zeroIndexed)).toThrow();
  // Non-minimal length encoding (ai=24 for value 3)
  const nonMinimal = hex("a3011803");
  expect(() => crypto.decodeClientAuthPayload(nonMinimal)).toThrow();
  // Unsorted profile map inside ClientInit
  const client = crypto.initiate(viewer, offer, host);
  const encoded = crypto.encodeClientInit(client.init);
  client.cancel();
  // Swap [1:1, 2:3] (01 01 02 03) -> [2:3, 1:1] (02 03 01 01)
  const idx = encoded.indexOf(hex("a201010203"));
  expect(idx).toBeGreaterThan(0);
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
    { features: 32n },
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
  for (const changes of [{ features: 32n }, { scopes: 32n }, { profiles: new Map([[3, 1]]) }]) {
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
