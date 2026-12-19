import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PWF3_MAGIC, WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { inventory, openViewer, tuple } from "../packages/federation/relay/viewer";
import { Session, fields } from "../packages/federation/src/pwf3-transport/session";
import { CollectionRpc } from "../packages/federation/src/pwf3-navigation/rpc";
import { failure } from "../packages/federation/src/pwf3/cbor";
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

async function handshake(grantReduced, navigation = 4) {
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
  expect(init.profiles.get(1)).toBe(4);
  expect(init.pq).toBeUndefined();
  const server = respond(host, init, { ...init, profiles: new Map([[1, navigation], [2, 1]]) });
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

it("keeps the phone session usable after the real owner deadline aborts a read", async () => {
  const host = identity(randomUUID()), device = identity("device");
  const started = Promise.withResolvers();
  const rpc = new CollectionRpc(() => 1);
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close: vi.fn(),
    send(bytes) { session.receive(Buffer.from(bytes)); },
  });
  const session = new Session({
    write(bytes, done) {
      socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
      done();
    },
    pause() {}, resume() {}, close() {},
  }, {
    identity: host, role: 2, features: 0x120n, profiles: new Map([[1, 4], [2, 1]]), scopes: 7n,
    pins: () => [{ ...device, id: "device-" + device.key.toString("base64url"), scopes: 7n }],
    now: () => 0,
    async handle(frame, signal, active) {
      if (frame.lane !== 2) return;
      if (frame.streamId === 1) {
        await rpc.handle(active, frame, signal, async () => {
          started.resolve(signal);
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          return failure(WireErrorCode.ERR_CANCELLED);
        });
      } else {
        active.send({ ...frame, frameType: 2, payload: fields(tuple([], undefined, undefined, tuple(1, 0))) });
      }
    },
  });
  const viewer = await openViewer({ ...host, label: "", hostname: "example.com", key: host.key.toString("base64url"),
    provisioned: true, protocol: 3 }, { socket, key: device.key, sign: async data => device.sign(data) },
    new AbortController().signal, () => {}, () => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = viewer.read("collection.read", inventory()).catch(error => error);
    const signal = await started.promise;
    vi.advanceTimersByTime(10000);
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
    const page = await viewer.read("thread.history", tuple(tuple("thread", "codex"), 10));
    expect(page.get(1)).toEqual([]);
    expect(socket.close).not.toHaveBeenCalled();
  } finally {
    viewer.close();
    session.close();
    vi.useRealTimers();
  }
});

it.each(["alive", "silent", "denied"])("shares a probe after concurrent phone read deadlines (%s)", async state => {
  const { send, opening, take, closed, rx, sent } = await handshake();
  send(message(1, 11, 2, 7));
  const viewer = await opening;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const timestamp = performance.now() + 15000;
    const results = Promise.allSettled([
      viewer.read("thread.history", tuple(tuple("thread", "codex"), 10)),
      viewer.read("collection.read", inventory()),
    ]);
    for (const id of [1, 2]) expect(rx.receive(await take()).readUInt32BE(8)).toBe(id);
    vi.advanceTimersByTime(15000);
    for (const result of await results) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: WireErrorCode.ERR_DEADLINE_EXCEEDED } });
    }
    for (const id of [1, 2]) {
      const cancel = message(2, 4, WireErrorCode.ERR_CANCELLED);
      cancel.writeUInt32BE(id, 8);
      expect(rx.receive(await take())).toEqual(cancel);
      if (id === 1) expect(rx.receive(await take())).toEqual(message(1, 3, timestamp));
    }
    expect(closed).not.toHaveBeenCalled();
    if (state !== "silent") {
      send(message(1, 4, timestamp));
      const late = state === "denied" ? message(2, 3, WireErrorCode.ERR_SCOPE_DENIED)
        : message(2, 2, tuple([], undefined, undefined, tuple(1, 0)));
      late.writeUInt32BE(1, 8);
      send(late);
      if (state === "denied") await vi.waitFor(() => expect(closed).toHaveBeenCalled());
      else expect(rx.receive(await take())).toEqual(message(1, 6, 2, 1, late.length));
    }
    vi.advanceTimersByTime(20000);
    expect(closed).toHaveBeenCalledTimes(state === "alive" ? 0 : 1);
    expect(sent).toHaveLength(0);
  } finally {
    viewer.close();
    vi.useRealTimers();
  }
});

it("allows the owner deadline response to arrive before the phone disconnects", async () => {
  const { send, opening, take, closed } = await handshake();
  send(message(1, 11, 2, 3));
  const viewer = await opening;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = viewer.read("collection.read", inventory()).catch(error => error);
    await take();
    vi.advanceTimersByTime(10050);
    expect(closed).not.toHaveBeenCalled();
    const error = message(2, 3, WireErrorCode.ERR_DEADLINE_EXCEEDED);
    error.writeUInt32BE(1, 8);
    send(error);
    expect(await result).toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
    expect(closed).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    viewer.close();
  }
});

it.each([2, 3, 4])("authenticates a phone with the owner's selected navigation v%i", async navigation => {
  const { send, opening, rx, tx, take } = await handshake(undefined, navigation);
  send(message(1, 11, 2, 3));
  const viewer = await opening;
  expect(viewer.scopes).toBe(3);
  expect(viewer.navigation).toBe(navigation);
  const result = viewer.read("collection.read", inventory());
  expect(rx.receive(await take())[7]).toBe(1);
  const digest = new Uint8Array(32);
  const response = message(2, 2, tuple(3, digest, tuple(1, 0), digest, new Uint8Array(16),
    [], undefined, 0, undefined, tuple("complete", "Studio")));
  response.writeUInt32BE(1, 8);
  send(response);
  if (navigation === 2) await expect(result).rejects.toThrow();
  else {
    expect((await result).get(10)).toEqual(tuple("complete", "Studio"));
    expect(rx.receive(await take())[7]).toBe(2);
  }
  viewer.close();
  tx.zeroize();
  rx.zeroize();
});

async function connect(grantReduced) {
  const { changed, closed, sent, send, tx, rx, take, opening } = await handshake(grantReduced);
  send(message(1, 11, 2, 7));
  const viewer = await opening;
  const target = tuple("thread", "codex");
  const snapshot = tuple(1, 0);
  const history = viewer.read("thread.history", tuple(target, 10));
  expect(rx.receive(await take())[7]).toBe(1);
  const response = message(2, 2, tuple([], undefined, undefined, snapshot));
  response.writeUInt32BE(1, 8);
  send(response);
  await history;
  expect(rx.receive(await take())).toEqual(message(3, 2, 1, "thread", target, snapshot));
  expect(rx.receive(await take())[7]).toBe(6);
  send(message(3, 3, 1, snapshot));
  return { changed, closed, sent, send, tx, rx, take, close() { viewer.close(); tx.zeroize(); rx.zeroize(); } };
}

function update(index, size = 1) {
  const items = [];
  for (let offset = 0; offset < size; offset += 30000) {
    items.push(tuple("item", "assistant", "a".repeat(Math.min(30000, size - offset)), "local", offset));
  }
  return message(3, 1, 1, index, index + 1, [tuple("turn", items)], undefined, 1);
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
      for (let i = 0; i < count; i++) peer.send(update(peer.changed.mock.calls.length + i, 8192));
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
    let seq = 0;
    for (const grant of [5, 1, 0, 1]) {
      peer.send(frame(1, 10, grant));
      peer.send(update(seq++));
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
    // SESSION_ROLE + history + subscription ACK + 60 invalidations + first fragment = 64 records.
    for (const target of [20, 40, 60]) {
      const start = peer.changed.mock.calls.length;
      for (let i = start; i < target; i++) peer.send(update(i));
      await vi.waitFor(() => expect(peer.changed).toHaveBeenCalledTimes(target), { interval: 1 });
    }
    const bytes = update(60, 65520);
    peer.send(bytes.subarray(0, 65535));
    peer.send(bytes.subarray(65535));
    expect(peer.rx.receive(await peer.take())[7]).toBe(6);
    expect(peer.changed).toHaveBeenCalledTimes(61);
  } finally { peer.close(); }
});
