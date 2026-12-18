import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PWF3_MAGIC } from "../packages/shared/src/contracts/pwf3";
import { openViewer, tuple } from "../packages/federation/relay/viewer";
import { encodeBytes } from "../packages/federation/src/pwf3/cbor-values";
import { decodeClientInit, decodeClientFinish, encodeServerAccept, RecordCipher, respond } from "../packages/federation/src/pwf3-crypto/index";

// Reach the real count boundary with a small trace on both endpoints.
vi.mock("../packages/shared/src/contracts/pwf3", async importOriginal => ({
  ...await importOriginal(), PWF3_REKEY_RECORDS: 64,
}));

function identity(id) {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, sign: (data) => sign(null, data, pair.privateKey) };
}

function frame(lane, type, value, padding = 0) {
  return message(lane, type, value, new Uint8Array(padding));
}

function message(lane, type, ...values) {
  const payload = encodeBytes(tuple(...values));
  const header = Buffer.alloc(16);
  header.writeUInt32BE(PWF3_MAGIC);
  header.set([3, lane, 0, type], 4);
  header.writeUInt32BE(payload.length, 12);
  return Buffer.concat([header, payload]);
}

async function handshake(grantReduced) {
  const host = identity(randomUUID()), device = identity("device");
  const sent = [];
  const closed = vi.fn(), changed = vi.fn();
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close: closed,
    send(bytes) { sent.push(bytes); },
  });
  const deliver = (data) => socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
  async function take() {
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { interval: 1 });
    return sent.shift();
  }
  const opening = openViewer({ ...host, label: "", hostname: "example.com", key: host.key.toString("base64url"),
    provisioned: true, protocol: 3 }, { socket, key: device.key, sign: async data => device.sign(data) },
    new AbortController().signal, changed, () => {}, grantReduced);
  const init = decodeClientInit(await take());
  expect(init.features).toBe(0x120n);
  expect(init.pq).toBeUndefined();
  const server = respond(host, init, init);
  deliver(encodeServerAccept(server.reply));
  const session = server.complete({ finish: decodeClientFinish(await take()).auth,
    pins: [{ id: "device-" + device.key.toString("base64url"), key: device.key, scopes: 7n }] });
  const rx = new RecordCipher(session.c2s, "receive"), tx = new RecordCipher(session.s2c, "send");
  session.zeroize();
  expect(rx.receive(await take())).toEqual(message(1, 11, 1, 0));
  function send(data, epoch = 1) {
    for (const record of tx.send(data, frame(1, 7, epoch))) deliver(record);
  }
  return { changed, closed, sent, send, tx, rx, take, opening };
}

async function connect(grantReduced) {
  const { changed, closed, sent, send, tx, rx, take, opening } = await handshake(grantReduced);
  send(message(1, 11, 2, 7));
  expect(rx.receive(await take())).toEqual(message(3, 2, 1, 1, null));
  send(frame(3, 3, 1));
  const viewer = await opening;
  return { changed, closed, sent, send, tx, rx, take, close() { viewer.close(); tx.zeroize(); rx.zeroize(); } };
}

it.each([
  ["a premature subscription ACK", frame(3, 3, 1)],
  ["a grant exceeding the signed selection", message(1, 11, 2, 15)],
])("rejects %s without subscribing", async (_, first) => {
  const peer = await handshake();
  try {
    peer.send(first);
    await expect(peer.opening).rejects.toThrow("Could not authenticate computer");
    expect(peer.sent).toHaveLength(0);
  } finally {
    peer.tx.zeroize();
    peer.rx.zeroize();
  }
});

it("returns feed credit in batches across increasing burst sizes", async () => {
  const peer = await connect();
  try {
    for (const count of [4, 8, 16]) {
      for (let i = 0; i < count; i++) peer.send(frame(3, 1, 1, 8192));
      peer.send(frame(1, 3, 1));
      for (let i = 0; i < count / 4; i++) expect(peer.rx.receive(await peer.take())[7]).toBe(6);
      expect(peer.rx.receive(await peer.take())[7]).toBe(4);
    }
    expect(peer.changed).toHaveBeenCalledTimes(28);
  } finally { peer.close(); }
});

it("allows successive subsets and closes on regrant", async () => {
  const grants = [];
  const peer = await connect(scopes => grants.push(scopes));
  try {
    peer.send(frame(1, 10, 7)); // Repeating the current grant is not a reduction.
    for (const grant of [5, 1, 0, 1]) {
      peer.send(frame(1, 10, grant));
      peer.send(frame(3, 1, 1));
    }
    await vi.waitFor(() => expect(peer.closed).toHaveBeenCalled());
    expect(peer.changed).toHaveBeenCalledTimes(3);
    expect(grants).toEqual([5, 1, 0]);
  } finally { peer.close(); }
});

it("interoperates with Node through hourly updates in both directions", async () => {
  const now = vi.spyOn(Date, "now");
  let time = Date.now();
  now.mockImplementation(() => time);
  const peer = await connect();
  try {
    for (let epoch = 1; epoch <= 4; epoch++) {
      time += 3600001;
      peer.send(frame(1, 3, epoch), epoch);
      expect(peer.rx.receive(await peer.take())[7]).toBe(7);
      peer.rx.acceptKeyUpdate();
      expect(peer.rx.receive(await peer.take())[7]).toBe(4);
    }
  } finally { now.mockRestore(); peer.close(); }
});

it("retains the partial frame across a count-based update", async () => {
  const peer = await connect();
  try {
    // SESSION_ROLE + subscription ACK + 61 invalidations + first fragment = 64 records.
    for (const target of [20, 40, 61]) {
      const start = peer.changed.mock.calls.length;
      for (let i = start; i < target; i++) peer.send(frame(3, 1, 1));
      await vi.waitFor(() => expect(peer.changed).toHaveBeenCalledTimes(target), { interval: 1 });
    }
    const bytes = frame(3, 1, 1, 65520);
    peer.send(bytes.subarray(0, 65535));
    peer.send(bytes.subarray(65535));
    expect(peer.rx.receive(await peer.take())[7]).toBe(6);
    expect(peer.changed).toHaveBeenCalledTimes(62);
  } finally { peer.close(); }
});
