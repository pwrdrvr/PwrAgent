import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import * as crypto from "../index";
import { hash } from "../errors";
import * as primitives from "../errors";

const fill = (byte: number) => Buffer.alloc(32, byte);
const hex = (data: string) => Buffer.from(data, "hex");
const seed = hex("302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
function identity(id: string, privateKey: KeyObject = generateKeyPairSync("ed25519").privateKey) {
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 15n, name: "Mac Studio",
    sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
const host = identity("peer-host-01", createPrivateKey({ key: seed, format: "der", type: "pkcs8" }));
const viewer = identity("peer-viewer-01");
const offer = { features: 31n, scopes: 15n, profiles: new Map([[2, 3]]) };
const selection = { ...offer, features: 15n };

it("vector 7 binds both flights and the RFC 8032 server signature", () => {
  const data = crypto.transcript(
    { version: 3, ephemeral: fill(17), nonce: fill(51), features: 31n },
    { version: 3, ephemeral: fill(34), nonce: fill(68), features: 15n });
  expect(data.length).toBe(164);
  const th = hash(data);
  expect(th.toString("hex")).toBe("60f801625e40d4ca2897226603a6abdb909ebcaabd3f85ad7916058ed4cabf55");
  expect(host.sign(crypto.signatureInput("server", th)).toString("hex")).toBe(
    "b04464af43117c86d9f4a2d4938092d4a1eb8939cd6ab197291a25971ef5d017"
    + "fa7061642d12794a50a492424f8af820558504f1494a062dd1af9bbb8acb8703");
});

it("vector 8 encodes the complete host AD", () => {
  const ad = crypto.associatedData("host", { ...host, scopes: 63n });
  expect(ad).toEqual(hex("505746332d63706163652d61642d686f73742d763300000c706565722d686f73742d3031"
    + "000a4d61632053747564696fd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a000000000000003f"));
  expect(hash(ad).toString("hex")).toBe("e25f2328d438f1648b9a7e0ed9913a7cb4b60e710187fdc3d42dede89a6f963f");
});

it("vector 9 binds the requested authority to the SAS", () => {
  const result = crypto.sas(host, { ...viewer, key: fill(85) }, fill(119), fill(102));
  expect(result.digest.toString("hex")).toBe("4fc8d05f1b0f6f4a3d919baf88b4bcd3b9a52e4f1d5179259f006ad38c56ff98");
  expect(result.code).toBe("560607");
  expect(result.words).toHaveLength(4);
});

it("draft-irtf-cfrg-cpace-17 B.1.1 generator", () => {
  expect(crypto.generator(Buffer.from("Password"), hex("6f630b425f726573706f6e6465720b415f696e69746961746f72"),
    hex("7e4b4791d6a8ef019b936c79fb7f2c57"))).toEqual(
    hex("64e8099e3ea682cfdc5cb665c057ebb514d06bf23ebc9f743b51b82242327074"));
});

it("authenticates both identities and intersects the current pin policy", () => {
  const client = crypto.initiate(viewer, offer, host);
  const server = crypto.respond(host, client.init, selection);
  const { finish, session } = client.accept(server.reply);
  expect(server.reply.auth.includes(host.key)).toBe(false);
  expect(finish.includes(viewer.key)).toBe(false);
  const accepted = server.complete({ finish, pins: [{ ...viewer, scopes: 1n }] });
  expect(accepted.scopes).toBe(1n);
  expect(accepted.c2s).toEqual(session.c2s);
  expect(accepted.s2c).toEqual(session.s2c);
  expect(accepted.c2s).not.toEqual(session.s2c);
  expect(accepted.sessionBindingId).toEqual(session.sessionBindingId);
  expect(() => client.accept(server.reply)).toThrow();
  session.zeroize();
  expect(session.c2s).toEqual(fill(0));
  expect(session.s2c).toEqual(fill(0));
});

it("rejects wrong pins, revoked peers, tampered auth, low order points and escalations", () => {
  const client = crypto.initiate(viewer, offer, viewer);
  const server = crypto.respond(host, client.init, selection);
  expect(() => client.accept(server.reply)).toThrow();
  expect(() => crypto.pinnedScopes(viewer, [{ ...viewer, revoked: true }])).toThrow();
  expect(() => crypto.respond(host, { ...client.init, ephemeral: fill(0) }, selection)).toThrow();
  for (const changes of [{ scopes: 16n }, { features: 32n }, { profiles: new Map([[2, 4]]) }]) {
    expect(() => crypto.respond(host, client.init, { ...selection, ...changes })).toThrow();
  }
  const honest = crypto.initiate(viewer, offer, host);
  const reply = crypto.respond(host, honest.init, selection).reply;
  reply.auth[0] = reply.auth.readUInt8(0) ^ 1;
  expect(() => honest.accept(reply)).toThrow();
});

it("uses mutual one-shot CPace proofs and rejects a different password", () => {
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
    // A wiped 32-byte input identifies the secret among public transcript fields.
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
    // Four presented IDs, two initial pins and one renamed pin.
    expect(digest).toHaveBeenCalledTimes(7);
  } finally {
    digest.mockRestore();
  }
});

it("encodes only selected profiles during a handshake", () => {
  const writes = vi.spyOn(Buffer.prototype, "writeUInt16BE");
  try {
    const client = crypto.initiate(viewer, { ...offer, profiles: new Map([[5, 1], [2, 3]]) }, host);
    const server = crypto.respond(host, client.init, selection);
    const { finish, session } = client.accept(server.reply);
    server.complete({ finish, pins: [viewer] }).zeroize();
    session.zeroize();
    expect(writes).toHaveBeenCalledTimes(2);
  } finally {
    writes.mockRestore();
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
