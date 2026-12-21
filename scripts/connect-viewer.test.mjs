import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { pack, unpackPacket } from "../packages/federation/src/pwf3-transport/connect-channel";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { PWF3_MAGIC, WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { createThreadDispatch, inventory, openViewer, transcriptItems, tuple } from "../packages/federation/relay/viewer";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { phoneOptions } from "../packages/federation/src/pwf3-transport/connect-host";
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
  const closed = vi.fn(), changed = vi.fn(), disconnected = vi.fn();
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
    new AbortController().signal, changed, disconnected, grantReduced);
  const init = decodeClientInit(await take());
  expect(init.features).toBe(0x120n);
  expect(init.profiles.get(1)).toBe(5);
  expect(init.profiles.get(3)).toBe(1);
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
  return { changed, closed, disconnected, sent, send, tx, rx, take, opening };
}

it.each([1, 5, 20])("resumes the encrypted phone dashboard with %i contributors without rereading the list", async count => {
  const host = identity(randomUUID()), device = identity("device");
  const bridge = new ConnectBridge();
  const machine = { id: host.id, label: "Studio", hostname: "example.com", key: host.key.toString("base64url"),
    provisioned: true, protocol: 3 };
  const owners = new Map();
  let interest = 0, full = 0, validated = 0, bytes = 0;
  for (let n = 1; n < count; n++) {
    const revision = Buffer.alloc(32, n);
    owners.set("peer-" + n, async (_phone, _limit, _cursor, _signal, known) => {
      if (known) validated++;
      else full++;
      return { ok: true, value: known ? {
        kind: "Unchanged", collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
      } : {
        kind: "Page", collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
        items: [tuple("same", undefined, undefined, "Remote " + n, undefined, 1, undefined, n)
          .set(17, "codex").set(18, "recent").set(19, false)],
      } };
    });
  }
  let title = "Local";
  const reads = new ConnectReads({
    ownerName: () => "Studio", gateway: {
      local: () => "local", owners: () => owners,
      setEventSubscriptions: (_, subscriptions) => { interest = subscriptions.length; },
    },
    index: async () => ({ threads: [{ id: "same", title, source: "codex", updatedAt: 100, inbox: { inInbox: false } }] }),
    read: async () => ({}), canonicalReview: async () => undefined,
  });
  const pins = () => [{ id: "device-" + device.key.toString("base64url"), key: device.key, scopes: 3n }];
  const calls = [];
  const options = { identity: host, local: { pins }, connected: bridge.phone, dashboard: true,
    handle(frame, signal, active) {
      calls.push(frame.lane);
      return reads.handle(frame, signal, active);
    } };
  expect(phoneOptions(options, pins).profiles.get(13)).toBe(1);
  const life = new AbortController();
  async function dial() {
    const socket = Object.assign(new EventTarget(), {
      protocol: "pwragent-fed.v3", bufferedAmount: 0, close() { session.close(); },
      send(chunk) { bytes += chunk.byteLength; session.receive(Buffer.from(chunk)); },
    });
    const session = new Session({
      write(chunk, done) {
        bytes += chunk.byteLength;
        socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(chunk).buffer }));
        done();
      },
      pause() {}, resume() {}, close() {},
    }, phoneOptions(options, pins, true));
    session.signal.addEventListener("abort", () => reads.closed(session));
    const viewer = await openViewer(machine, { socket, key: device.key, sign: async data => device.sign(data),
      onOffers() {}, dashboard: true }, life.signal, () => {}, () => {});
    expect(viewer.dashboard).toBe(true);
    expect(viewer.scopes).toBe(3);
    return viewer;
  }
  const ready = vi.fn(), batch = vi.fn(), reset = vi.fn();
  try {
    const first = await dial();
    const page = await first.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
    expect(page.get(6)).toHaveLength(count);
    expect(page.get(10).get(3)).toBe("local");
    expect(page.get(10).get(4)).toBe("Studio");
    first.followDashboard(page.get(3), { ready, batch, reset });
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce(), { interval: 1 });
    const cycles = Number(process.env.PHONE_RESUME_RUNS ?? 1);
    const cold = bytes;
    let current = first;
    for (let i = 0; i < cycles; i++) {
      expect(interest).toBe(count - 1);
      current.close();
      expect(interest).toBe(0);
      current = await dial();
      current.followDashboard(page.get(3), { ready, batch, reset });
      await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(i + 2), { interval: 1 });
    }
    expect(batch).not.toHaveBeenCalled();
    expect(calls).toEqual([2, ...Array(cycles + 1).fill(3)]);
    expect(full).toBe(count - 1);
    // Each resume reauthorizes. Starting remote demand can also trigger
    // one coalesced recheck before the next disconnect.
    expect(validated).toBeGreaterThanOrEqual(cycles * (count - 1));
    expect(validated).toBeLessThanOrEqual((2 * cycles + 1) * (count - 1));
    if (process.env.PHONE_RESUME_RUNS) console.log("Connect resume evidence", JSON.stringify({
      count, cycles, cold, warm: (bytes - cold) / cycles, full, validated,
    }));
    title = "Changed";
    reads.invalidate();
    await vi.waitFor(() => expect(batch).toHaveBeenCalledOnce(), { interval: 5 });
    expect(batch.mock.calls[0][0].get(4)[0].get(3)[0].get(2).get(4)).toBe(title);
    expect(reset).not.toHaveBeenCalled();
  } finally {
    life.abort();
    reads.dispose();
  }
});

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

it.each([true, false])("shares one encrypted wake probe and bounds silent handoff recovery (alive=%s)", async alive => {
  const { send, opening, take, closed, rx, sent, disconnected } = await handshake();
  send(message(1, 11, 2, 7));
  const viewer = await opening;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const timestamp = Math.floor(performance.now());
    for (let i = 0; i < 20; i++) viewer.checkLiveness();
    expect(rx.receive(await take())).toEqual(message(1, 3, timestamp));
    if (alive) {
      send(message(1, 4, timestamp));
      // The response to a later server ping fences processing of our pong.
      send(message(1, 3, 90));
      expect(rx.receive(await take())).toEqual(message(1, 4, 90));
    }
    vi.advanceTimersByTime(3000);
    expect(closed).toHaveBeenCalledTimes(alive ? 0 : 1);
    expect(disconnected).toHaveBeenCalledTimes(alive ? 0 : 1);
    expect(sent).toHaveLength(0);
  } finally {
    viewer.close();
    vi.useRealTimers();
  }
});

it.each(["alive", "silent", WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_AUTH_FAILED, WireErrorCode.ERR_PEER_REVOKED])("shares a probe after concurrent phone read deadlines (%s)", async state => {
  const { send, opening, take, closed, rx, sent, disconnected } = await handshake();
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
      const late = typeof state === "number" ? message(2, 3, state)
        : message(2, 2, tuple([], undefined, undefined, tuple(1, 0)));
      late.writeUInt32BE(typeof state === "number" ? 2 : 1, 8);
      send(late);
      if (typeof state === "number") await vi.waitFor(() => expect(disconnected).toHaveBeenCalledWith(expect.objectContaining({ code: state })));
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

it("gives command.dispatch a 30s deadline and cancels the RPC without closing the session on timeout", async () => {
  const { send, opening, take, closed } = await handshake(undefined, 5);
  send(message(1, 11, 2, 15));
  const viewer = await opening;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const req = await createThreadDispatch(randomUUID(), randomUUID(), Date.now(), "codex", "scratch");
    const result = viewer.read("command.dispatch", req).catch(error => error);
    await take();
    // Must stay open well past the 10s read deadline while a slow mutation runs.
    vi.advanceTimersByTime(25000);
    expect(closed).not.toHaveBeenCalled();
    // At 35s (30s deadline + 5s wire grace), rejects with retryable ERR_DEADLINE_EXCEEDED without closing socket.
    vi.advanceTimersByTime(10050);
    const err = await result;
    expect(err).toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED, retryable: true });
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
  const page = await history;
  expect(rx.receive(await take())).toEqual(message(3, 2, 1, "thread", target, snapshot));
  expect(rx.receive(await take())[7]).toBe(6);
  send(message(3, 3, 1, snapshot));
  return { viewer, page, changed, closed, sent, send, tx, rx, take, close() { viewer.close(); tx.zeroize(); rx.zeroize(); } };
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
  ["a grant exceeding the signed selection", message(1, 11, 2, 31)],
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

// Real phone/edge, gateway/peer and nested phone/owner sessions. Only
// the byte pipes, caller pins and the owner's data source are fixtures.
it("requires both grants and isolates colliding histories on one gateway", async () => {
  const life = new AbortController();
  const edge = new ConnectBridge();
  const pin = (device, scopes) => ({ ...device, id: "device-" + device.key.toString("base64url"), scopes });
  const gateway = identity(randomUUID());
  const machine = host => ({ id: host.id, key: host.key.toString("base64url"), label: "Owner",
    hostname: "example.com", provisioned: true, protocol: 3 });
  const grant = 7n;
  const sender = { ...gateway, scopes: grant };
  const port = target => ({
    pause() {}, resume() {}, close() {},
    write(bytes, done) { queueMicrotask(() => { target().receive(bytes); done(); }); },
  });
  const scope = { features: 0x120n, profiles: new Map([[1, 1], [13, 1]]), scopes: grant, receiveScopes: grant,
    now: () => performance.now(), async handle() { throw new Error("Unexpected outer read"); } };
  const handset = identity("device");
  const via = (bridge, host, pins, handle) => phoneOptions({
    identity: host, connected: bridge?.phone, handle, local: { pins }, signal: life.signal,
  }, pins);
  let forward = false;
  const outer = via(edge, gateway, () => [pin(handset, 7n)], scope.handle);
  edge.activate({ owner: outer, offer: () => undefined, forward: () => forward }, life.signal);
  const targets = ["First", "Second"].map((label, index) => {
    const bridge = new ConnectBridge();
    const host = identity(randomUUID()), device = identity("device");
    const receiver = { ...host, scopes: grant };
    const peer = new Session(port(() => source), {
      ...scope, identity: receiver, pins: () => [sender], ready: session => bridge.peer(session, () => 7),
    });
    const source = new Session(port(() => peer), {
      ...scope, identity: sender, pins: () => [receiver], ready: session => edge.peer(session, () => 7),
    }, receiver);
    let approved = true;
    let offered = true;
    const calls = [];
    const owner = via(undefined, host, () => approved ? [pin(device, index ? 3n : 7n)] : [],
      async (frame, signal, session) => {
        if (frame.lane !== 2) return;
        calls.push(session.peer);
        const items = Array.from({ length: 3 }, (_, n) => tuple(String(n), "assistant", label.repeat(4800), "local", 0));
        session.send({ ...frame, frameType: 2, payload: fields(tuple([tuple(label, items)], undefined, undefined, tuple(1, 0))) });
      });
    bridge.activate({ owner, offer: () => offered ? { id: host.id, key: machine(host).key, label, grant: 7 } : undefined,
      forward: () => false }, life.signal);
    life.signal.addEventListener("abort", () => { peer.close(); source.close(); });
    return { device, host, calls, peer, withdraw() { offered = false; bridge.refresh(); },
      revoke() { approved = false; bridge.refresh(); } };
  });
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close() { session.close(); },
    send(bytes) { session.receive(Buffer.from(bytes)); },
  });
  const session = new Session({
    write(bytes, done) {
      socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
      done();
    },
    pause() {}, resume() {}, close() { socket.dispatchEvent(new Event("close")); },
  }, outer);
  const connect = (host, device, socket, onOffers) => openViewer(machine(host), {
    socket, key: device.key, sign: async bytes => device.sign(bytes), onOffers,
  }, life.signal, () => {}, () => {});
  const directory = vi.fn();
  const history = viewer => viewer.read("thread.history", tuple(tuple("same", "codex"), 10));
  try {
    const gatewayViewer = await connect(gateway, handset, socket, directory);
    await vi.waitFor(() => expect(directory).toHaveBeenCalled(), { interval: 1 });
    expect(gatewayViewer.offers).toEqual([]);
    forward = true;
    edge.refresh();
    await vi.waitFor(() => expect(gatewayViewer.offers).toHaveLength(2), { interval: 1 });
    const open = async (target, device = target.device) =>
      connect(target.host, device, await gatewayViewer.openOwner(machine(target.host)));
    await expect(open(targets[0], handset)).rejects.toThrow();
    const [first, second] = await Promise.all(targets.map(target => open(target)));
    expect([first.scopes, second.scopes]).toEqual([7, 3]);
    // Stall the first fragment at the target's real Session port. The
    // nested writer must not enqueue a second fragment or the next record.
    const gate = Promise.withResolvers();
    const targetPeer = targets[0].peer;
    const write = targetPeer.sendStream.bind(targetPeer);
    let held = 0;
    const pause = vi.spyOn(targetPeer, "sendStream").mockImplementation(async frame => {
      const packet = unpackPacket(frame.payload);
      if (packet.kind === 5 && (packet.more || held)) {
        held++;
        await gate.promise;
      }
      return write(frame);
    });
    const pendingPage = history(first);
    let otherPage;
    try {
      await vi.waitFor(() => expect(held).toBe(1), { interval: 1 });
      otherPage = await history(second);
      expect(held).toBe(1);
    } finally {
      pause.mockRestore();
      gate.resolve();
    }
    const pages = [await pendingPage, otherPage];
    expect(pages.map(page => page.get(1)[0].get(1))).toEqual(["First", "Second"]);
    for (const target of targets) expect(target.calls).toEqual([pin(target.device, 0n).id]);
    targets[0].revoke();
    await vi.waitFor(() => expect(first.scopes).toBe(0), { interval: 1 });
    expect((await history(second)).get(1)[0].get(1)).toBe("Second");
    targets[1].withdraw();
    await vi.waitFor(() => expect(second.scopes).toBe(0), { interval: 1 });
    expect(gatewayViewer.scopes).toBe(7);
  } finally { life.abort(); }
});

// A single clock step delivers one authenticated packet or a policy change.
// The oracle tracks only the live binding for an owner, never the gateway's
// rewritten channel number. A delayed reply must reach that binding or none.
function circuitLink(wait) {
  const abort = new AbortController();
  const writes = [];
  let receive;
  return {
    session: {
      signal: abort.signal, profiles: new Map([[13, 1]]), receiveScopes: 7n, peerReceiveScopes: 7n,
      bindConnect(handler) { receive = handler; },
      send(frame) { writes.push(unpackPacket(frame.payload)); },
      sendStream(frame) { this.send(frame); return wait ?? Promise.resolve(); },
    },
    writes,
    emit(value) { return receive({ payload: pack(value) }); },
  };
}

const ownerOffer = { id: "12345678-1234-4234-8234-000000000001", key: "a".repeat(43), grant: 7, label: "Owner" };

it.each([2, 4, 8])("bounds startup policy lookups for %i peers with and without owner sharing", size => {
  const counts = [false, true].map(sharing => {
    const bridge = new ConnectBridge();
    const policy = vi.fn(() => 7);
    if (sharing) bridge.activate({ offer: () => ownerOffer }, new AbortController().signal);
    for (let i = 0; i < size; i++) bridge.peer(circuitLink().session, policy);
    return policy.mock.calls.length;
  });
  expect(counts).toEqual([0, size]);
});

it.each([3, 7])("keeps the requested grant %i across changes to the offered ceiling", grant => {
  const bridge = new ConnectBridge();
  const phone = circuitLink(), peer = circuitLink();
  bridge.activate({ forward: () => true, offer: () => undefined }, new AbortController().signal);
  bridge.peer(peer.session, () => 7);
  bridge.phone(phone.session);
  const offer = ceiling => peer.emit({ kind: 1, offers: [{ ...ownerOffer, grant: ceiling }] });
  offer(3);
  offer(7);
  const { id, key } = ownerOffer;
  phone.emit({ kind: 2, id, key, channel: 1, grant });
  expect(peer.writes.at(-1)).toMatchObject({ kind: 2, grant });
  const chunk = { channel: 1, bytes: Uint8Array.of(42), more: false };
  phone.emit({ kind: 3, ...chunk });
  expect(peer.writes.at(-1).kind).toBe(3);
  peer.emit({ kind: 5, ...chunk });
  expect(phone.writes.at(-1).kind).toBe(5);
  offer(3);
  expect(peer.writes.at(-1).kind).toBe(grant === 3 ? 3 : 4);
});

it.each([3, 5])("withholds inbound credit until the downstream write completes for kind %i", async kind => {
  const bridge = new ConnectBridge();
  const gate = Promise.withResolvers();
  const phone = circuitLink(kind === 5 ? gate.promise : undefined);
  const peer = circuitLink(kind === 3 ? gate.promise : undefined);
  bridge.activate({ forward: () => true, offer: () => undefined }, new AbortController().signal);
  bridge.peer(peer.session, () => 7);
  bridge.phone(phone.session);
  peer.emit({ kind: 1, offers: [ownerOffer] });
  const { id, key } = ownerOffer;
  phone.emit({ kind: 2, id, key, channel: 1, grant: 7 });
  const source = kind === 3 ? phone : peer;
  const consumed = vi.fn();
  const work = Promise.resolve(source.emit({ kind, channel: 1, bytes: new Uint8Array(60000), more: true })).then(consumed);
  await Promise.resolve();
  expect(consumed).not.toHaveBeenCalled();
  gate.resolve();
  await work;
  expect(consumed).toHaveBeenCalledOnce();
});

it.each([2, 4, 8])("bounds forwarded work with %i owners across withdrawal and late delivery", size => {
  const bridge = new ConnectBridge();
  const life = new AbortController();
  let forward = true;
  bridge.activate({ forward: () => forward, offer: () => undefined }, life.signal);
  const phone = circuitLink();
  const owners = Array.from({ length: size }, (_, i) => {
    const peer = circuitLink();
    bridge.peer(peer.session, () => 7);
    const id = "12345678-1234-4234-8234-" + String(i).padStart(12, "0");
    const offer = { id, key: "a".repeat(43), grant: 7, label: "Machine " + i };
    peer.emit({ kind: 1, offers: [offer] });
    return { ...peer, offer };
  });
  bridge.phone(phone.session);
  expect(phone.writes.at(-1).offers).toHaveLength(size);
  let next = 0;
  function open(peer) {
    const { id, key } = peer.offer;
    phone.emit({ kind: 2, id, key, channel: ++next, grant: 7 });
    expect(peer.writes.at(-1).kind).toBe(2);
    return { from: peer.writes.at(-1).channel, to: next };
  }
  const routes = owners.map(open);
  const reply = (peer, channel) => peer.emit({ kind: 5, channel, bytes: Uint8Array.of(1), more: false });
  for (const [i, peer] of owners.entries()) {
    reply(peer, routes[i].from);
    expect(phone.writes.at(-1)).toMatchObject({ kind: 5, channel: routes[i].to });
  }
  expect(owners.reduce((n, peer) => n + peer.writes.length, 0)).toBe(size);
  expect(phone.writes).toHaveLength(size + 1);
  const first = owners[0];
  first.emit({ kind: 1, offers: [] });
  first.emit({ kind: 1, offers: [first.offer] });
  const replacement = open(first);
  const baseline = phone.writes.length;
  reply(first, routes[0].from);
  expect(phone.writes).toHaveLength(baseline);
  reply(first, replacement.from);
  expect(phone.writes.at(-1)).toMatchObject({ kind: 5, channel: replacement.to });
  forward = false;
  bridge.refresh();
  const retired = phone.writes.length;
  for (const [i, peer] of owners.entries()) reply(peer, i ? routes[i].from : replacement.from);
  expect(phone.writes).toHaveLength(retired);
  expect(phone.writes.at(-1).offers).toEqual([]);
  life.abort();
});

it("ignores a duplicate transcript batch and retires a gapped feed before late frames", async () => {
  const peer = await connect();
  try {
    for (const index of [0, 0, 2, 1]) peer.send(update(index));
    peer.send(frame(1, 3, 1));
    let type;
    do { type = peer.rx.receive(await peer.take())[7]; } while (type !== 4);
    expect(peer.changed).toHaveBeenCalledTimes(2);
    expect(peer.changed).toHaveBeenLastCalledWith(true);
  } finally { peer.close(); }
});

it("joins UTF-8 offsets within a turn and never across turns", () => {
  const part = (text, offset) => tuple("i", "assistant", text, "message", offset);
  const rows = transcriptItems([tuple("a", [part("λ", 0), part("😀", 2)]), tuple("b", [part("!", 0)])]);
  expect(rows.map(row => row.get(3))).toEqual(["λ😀", "!"]);
});

it("applies contiguous native message bytes once and invalidates a bad offset", async () => {
  const peer = await connect();
  try {
    const apply = vi.fn(() => true);
    peer.viewer.followText(peer.page, apply);
    for (const [seq, offset, text] of [[0, 0, "λ"], [0, 0, "λ"], [1, 2, "😀"], [2, 3, "late"], [3, 7, "again"], [4, 12, "more"]]) {
      const part = tuple("item", "assistant", text, "message", offset);
      peer.send(message(3, 1, 1, seq, seq + 1, [tuple("turn", [part])], undefined, 1));
    }
    peer.send(frame(1, 3, 1));
    const sent = peer.rx.receive(await peer.take());
    expect(sent).toEqual(message(3, 4, 1));
    expect(peer.rx.receive(await peer.take())[7]).toBe(4);
    expect(apply.mock.calls).toEqual([["item", "λ", true], ["item", "😀", false]]);
    expect(peer.changed).toHaveBeenCalledOnce();
  } finally { peer.close(); }
});

it("pushes turns and items of every role in feed order and retires the binding once on an older turn", async () => {
  const peer = await connect();
  try {
    const changes = [];
    peer.viewer.followThread(peer.page, change => {
      changes.push(change.kind === "turn" ? [change.turnId, change.fresh] : [change.id, change.role, change.text, change.fresh]);
      return true;
    });
    const part = (id, role, text, offset) => tuple(id, role, text, "message", offset);
    const batches = [
      [tuple("t1", [])],
      [tuple("t1", [part("u", "user", "Hi", 0), part("a", "assistant", "λ", 0)])],
      [tuple("t1", [part("a", "assistant", "😀", 2)]), tuple("t1", [])],
      [tuple("t2", [part("b", "tool", "ran", 0)])],
      // A turn the binding already passed cannot be appended in place.
      [tuple("t1", [part("c", "user", "late", 0)])],
      [tuple("t2", [part("b", "tool", "!", 3)])],
    ];
    for (const [seq, events] of batches.entries()) peer.send(message(3, 1, 1, seq, seq + 1, events, undefined, 1));
    peer.send(frame(1, 3, 1));
    expect(peer.rx.receive(await peer.take())).toEqual(message(3, 4, 1));
    expect(peer.rx.receive(await peer.take())[7]).toBe(4);
    expect(changes).toEqual([
      ["t1", true], ["u", "user", "Hi", true], ["a", "assistant", "λ", true],
      ["a", "assistant", "😀", false], ["t1", false], ["t2", true], ["b", "tool", "ran", true],
    ]);
    expect(peer.changed).toHaveBeenCalledOnce();
  } finally { peer.close(); }
});

it("retires a pushed binding on a byte offset gap and on a refused change", async () => {
  for (const refuse of [false, true]) {
    const peer = await connect();
    try {
      const apply = vi.fn(change => !(refuse && change.kind === "item" && change.text === "b"));
      peer.viewer.followThread(peer.page, apply);
      const part = (text, offset) => tuple("i", "assistant", text, "message", offset);
      peer.send(message(3, 1, 1, 0, 1, [tuple("t", [part("a", 0)])], undefined, 1));
      peer.send(message(3, 1, 1, 1, 2, [tuple("t", [part("b", refuse ? 1 : 5)])], undefined, 1));
      peer.send(message(3, 1, 1, 2, 3, [tuple("t", [part("c", 2)])], undefined, 1));
      peer.send(frame(1, 3, 1));
      expect(peer.rx.receive(await peer.take())).toEqual(message(3, 4, 1));
      expect(peer.rx.receive(await peer.take())[7]).toBe(4);
      expect(apply.mock.calls.filter(([change]) => change.kind === "item").map(([change]) => change.text))
        .toEqual(refuse ? ["a", "b"] : ["a"]);
      expect(peer.changed).toHaveBeenCalledOnce();
    } finally { peer.close(); }
  }
});

// Model: an owner streams turns and items of any role, in UTF-8 segments at
// their byte offsets, grouped into batches arbitrarily. One generated fault
// may follow: an older turn, a byte gap, an item re-sent from offset 0, or a
// change the page refuses. The binding applies exactly the changes before the fault, in
// feed order, then retires once: one cancel, one invalidation, nothing more.
const unit = fc.oneof(
  fc.record({ kind: fc.constant("turn") }),
  fc.record({ kind: fc.constant("boundary") }),
  fc.record({ kind: fc.constant("item"), role: fc.constantFrom("user", "assistant", "tool"), text: fc.constantFrom("a", "λ", "😀", " ok") }),
  fc.record({ kind: fc.constant("more"), text: fc.constantFrom("b", "é", "😀") }),
);
const stream = fc.record({
  units: fc.array(unit, { minLength: 1, maxLength: 16 }),
  sizes: fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 16, maxLength: 16 }),
  fault: fc.option(fc.record({ kind: fc.constantFrom("older", "gap", "resend", "refuse"), at: fc.nat(16) }), { nil: undefined }),
});

async function replayFeed({ units, sizes, fault }) {
  const bytes = text => new TextEncoder().encode(text).length;
  // The owner's stream as feed events and the changes each one implies.
  const events = [], expected = [];
  let turn, turns = 0, items = 0, lengths = new Map(), last;
  for (const step of units) {
    if (step.kind === "turn" || !turn) {
      turn = "t" + ++turns;
      lengths = new Map();
      last = undefined;
      events.push({ event: tuple(turn, []), change: [turn, true] });
      if (step.kind === "turn") continue;
    }
    if (step.kind === "boundary") {
      events.push({ event: tuple(turn, []), change: [turn, false] });
    } else if (step.kind === "item" || !last) {
      const id = "i" + ++items, role = step.role ?? "assistant", text = step.text;
      last = { id, role };
      lengths.set(id, bytes(text));
      events.push({ event: tuple(turn, [tuple(id, role, text, "message", 0)]), change: [id, role, text, true] });
    } else {
      const offset = lengths.get(last.id);
      lengths.set(last.id, offset + bytes(step.text));
      events.push({ event: tuple(turn, [tuple(last.id, last.role, step.text, "message", offset)]), change: [last.id, last.role, step.text, false] });
    }
  }
  // An older turn, gap or resend follows the valid stream, keeping it
  // internally consistent up to the fault. A refusal lands on any change.
  let refused, faultAt;
  if (fault) {
    const id = last?.id ?? "x";
    const offset = lengths.get(id) ?? 0;
    const gap = tuple(turn, [tuple(id, "assistant", "gap", "message", offset + 1)]);
    const faulty = fault.kind === "older" ? (turns > 1 ? tuple("t1", [tuple("late", "user", "late", "message", 0)]) : gap)
      : fault.kind === "gap" ? gap
      : fault.kind === "resend" ? tuple(turn, [tuple(id, "assistant", "again", "message", offset ? 0 : 1)])
      : undefined;
    if (faulty) {
      events.push({ event: faulty, change: undefined });
      faultAt = events.length - 1;
    } else refused = faultAt = Math.min(fault.at, events.length - 1);
  }
  const peer = await connect();
  try {
    const applied = [];
    let index = 0;
    peer.viewer.followThread(peer.page, change => {
      applied.push(change.kind === "turn" ? [change.turnId, change.fresh] : [change.id, change.role, change.text, change.fresh]);
      return index++ !== refused;
    });
    let seq = 0;
    for (let start = 0, batch = 0; start < events.length; batch++) {
      const size = sizes[batch % sizes.length];
      const group = events.slice(start, start + size).map(entry => entry.event);
      peer.send(message(3, 1, 1, seq, seq + 1, group, undefined, 1));
      seq++;
      start += size;
    }
    peer.send(frame(1, 3, 1));
    // The pong ends the run. The subscription cancel shares its type byte.
    const frames = [], cancel = JSON.stringify(message(3, 4, 1));
    for (;;) {
      const received = peer.rx.receive(await peer.take());
      if (received[7] === 4 && JSON.stringify(received) !== cancel) break;
      frames.push(received);
    }
    const valid = events.slice(0, faultAt ?? events.length).map(entry => entry.change);
    const changes = refused === undefined ? valid : [...valid, events[refused].change];
    expect(applied).toEqual(changes);
    const failed = faultAt !== undefined;
    expect({ cancels: frames.filter(sent => JSON.stringify(sent) === cancel).length, changed: peer.changed.mock.calls.length })
      .toEqual({ cancels: Number(failed), changed: Number(failed) });
  } finally { peer.close(); }
}

it("applies exactly the owner's stream up to the first fault and retires the binding once", async () => {
  await fc.assert(fc.asyncProperty(stream, replayFeed), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
