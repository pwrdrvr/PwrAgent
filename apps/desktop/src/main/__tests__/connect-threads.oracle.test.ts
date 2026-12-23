import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { phoneOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { DurableTurnReceipt } from "@pwragent/shared/contracts/durable-turn-requests";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import {
  createThreadDispatch, openViewer, readHistory, ReadError, todoResolveDispatch, transcriptItems, turnDispatch, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { gatewaySession, type GatewayWindow } from "../../../../../apps/ios/gateway";
import type { Computer as Pairing } from "../../../../../apps/ios/dashboard";
import type { ConnectThreadOwner } from "../federation/connect-threads";
import { ConnectReads } from "../federation/connect-reads";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const summaries = ["gateway_relay", "thread_navigation", "thread_detail"];
const capabilities: Record<0 | 3 | 7, string[]> = {
  0: ["thread_navigation"], 3: summaries, 7: [...summaries, "turn_control"],
};
const thread = { id: "same", backend: "codex" };
type Grant = 0 | 3 | 7;

/** A real encrypted computer. Only the provider and its receipt table are fakes. */
async function computer(id: string) {
  const root = mkdtempSync(join(tmpdir(), "connect-threads-"));
  const policy = new ProductionPolicy();
  const keys = generateKeyPairSync("ed25519");
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    }),
  }, id, root, [], pin => pin)!;
  const grants = new Map<string, Grant>();
  const connectBridge = new ConnectBridge();
  const receipts = new Map<string, DurableTurnReceipt>();
  const submitted: string[] = [];
  const state = { text: "Hello from " + id, listed: true, changed: () => {}, indexed: async () => {} };
  const owner: ConnectThreadOwner = {
    async index() {
      await state.indexed();
      return { directories: [], threads: state.listed ? [{
        id: thread.id, source: "codex", title: id, linkedDirectories: [], inbox: { inInbox: false },
      }] : [] } as unknown as NavigationQueryIndex;
    },
    read: async () => ({ replay: {
      messages: [{ id: "m", role: "assistant", text: state.text }], pagination: { hasPreviousPage: false },
    } }) as unknown as Awaited<ReturnType<ConnectThreadOwner["read"]>>,
    replies: {
      ownerId: () => id,
      async submit(scope, { request, clientRequest }, digest) {
        const key = scope + "/" + clientRequest.id;
        const saved = receipts.get(key);
        if (saved) return saved;
        const [input] = request.input;
        submitted.push(input?.type === "text" ? input.text : "");
        const receipt = {
          version: 1, id: clientRequest.id, ownerInstanceId: id, backend: "codex", threadId: thread.id,
          payloadHash: clientRequest.payloadHash, nativePayloadHash: digest, state: "dispatched",
          acceptedAt: 1, updatedAt: 2, expiresAt: 3, result: { turnId: "turn" },
        } as unknown as DurableTurnReceipt;
        receipts.set(key, receipt);
        return receipt;
      },
      get: async (scope, lookup) => receipts.get(scope + "/" + lookup.id) ?? null,
    },
  };
  const app = bindApplication(policy, carrier, {
    connectBridge, originRoot: root, full: () => true, directory: () => [],
    capabilities: (peer: string) => capabilities[grants.get(peer) ?? 0],
    permissions: () => ({ remoteShells: false, portForwarding: false }),
    services: () => undefined, pty: () => undefined, resourceCheckoutProtocol: () => undefined,
    connected() {}, disconnected() {}, callbacks: () => ({ onEnvelope() {} }),
    connectThreads: { threads: owner, onChanged(listener: () => void) { state.changed = listener; return () => {}; } },
    routing: { local: id, next: (peer: string) => peer, source: () => [], revoked: () => false },
  } as unknown as Parameters<typeof bindApplication>[2]);
  onTestFinished(() => {
    app.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return { id, app, carrier, paired: new Set<string>(), connectBridge, grants, owner, receipts, submitted, state,
    identity: await carrier.keys.loadOrCreate() };
}
type Computer = Awaited<ReturnType<typeof computer>>;

function port(remote: () => Session) {
  return {
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => { remote().receive(bytes); done(); });
    },
  };
}

async function link(gateway: Computer, owner: Computer, version: number) {
  const pin = ({ identity }: Computer) => ({ ...identity, name: identity.id, scopes: 7n });
  // A pairing outlives its connection.
  if (!gateway.paired.has(owner.id)) {
    await gateway.carrier.pairing.enroll(pin(owner));
    await owner.carrier.pairing.enroll(pin(gateway));
    gateway.paired.add(owner.id);
  }
  const ready = Promise.withResolvers<void>();
  const server: Session = new Session(port(() => client), {
    ...owner.carrier, identity: owner.identity, profiles: new Map(owner.carrier.profiles).set(13, version),
  });
  const client: Session = new Session(port(() => server), {
    ...gateway.carrier, identity: gateway.identity, scopes: 7n,
    ready(session) {
      gateway.carrier.adaptClient!(session, { onEnvelope() {} });
      ready.resolve();
    },
  }, pin(owner));
  await ready.promise;
  return { client, server, close() { client.close(); server.close(); } };
}

function device() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { key, privateKey, id: "device-" + key.toString("base64url") };
}

/** The shipped phone client over the shipped verified ingress. */
async function phone(gateway: Computer, reads: ConnectReads, scopes: bigint, user = device(), verified = true) {
  const abort = new AbortController();
  const pin = { id: user.id, key: user.key, scopes };
  const changed = vi.fn(), closed = vi.fn();
  const bound = Promise.withResolvers<void>();
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0,
    close() { session.close(); },
    send(bytes: Uint8Array) { queueMicrotask(() => session.receive(Buffer.from(bytes))); },
  });
  const session: Session = new Session({
    pause() {}, resume() {},
    close() { socket.dispatchEvent(new Event("close")); },
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
        done();
      });
    },
  }, phoneOptions({
    identity: gateway.identity, origin: "null", signal: abort.signal, dashboard: true,
    handle: reads.handle, closed: reads.closed,
    connected(session) { gateway.connectBridge.phone(session); bound.resolve(); },
    local: { pins: () => [pin], pairing: () => false, observe() {}, subscribe: () => () => {} },
  }, () => [pin], verified));
  const viewer = await openViewer({
    id: gateway.id, label: "Gateway", key: Buffer.from(gateway.identity.key).toString("base64url"),
    hostname: "gateway.example.com", protocol: 3, provisioned: true,
  }, {
    socket, key: user.key, dashboard: true,
    sign: async data => sign(null, Buffer.from(data), user.privateKey),
  }, abort.signal, changed, closed);
  // The phone is ready before the gateway has read its role frame.
  await bound.promise;
  return { viewer, session, changed, closed, user, pin, close: () => abort.abort() };
}

const gatewayId = "00000000-0000-4000-8000-000000000000";
const ownerIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] as const;

async function topology(id = gatewayId, ids: readonly string[] = ownerIds) {
  const gateway = await computer(id);
  const owners = await Promise.all(ids.map(computer));
  const { connectBridge: bridge } = gateway;
  const reads = new ConnectReads({
    ...gateway.owner, canonicalReview: async () => undefined,
    gateway: {
      local: () => gateway.id, owners: active => bridge.summaryOwners(active),
      access: active => bridge.threadAccess(active), threads: (active, owner) => bridge.ownerThreads(active, owner),
    },
  });
  onTestFinished(() => reads.dispose());
  return { gateway, owners, reads,
    // The runtime calls these when any policy or link changes.
    refresh() {
      for (const { app, connectBridge } of [gateway, ...owners]) {
        app.refreshNative();
        connectBridge.refresh();
      }
      reads.refreshDashboard();
    },
  };
}

async function code(result: Promise<unknown>) {
  try { await result; }
  catch (error) {
    if (error instanceof ReadError) return error.code;
    throw error;
  }
  return 0;
}
const requestId = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
async function send(viewer: Awaited<ReturnType<typeof phone>>["viewer"], owner: string, n: number) {
  const params = await turnDispatch(owner, tuple(thread.id, thread.backend), requestId(n), 1, "reply " + n);
  return viewer.read("command.dispatch", params, owner);
}
const lookup = (viewer: Awaited<ReturnType<typeof phone>>["viewer"], owner: string, n: number) =>
  viewer.read("command.receipt", tuple("turn.start", owner, requestId(n), tuple(thread.id, thread.backend)), owner);

const who = fc.constantFrom(0 as const, 1 as const);
const level = fc.constantFrom<Grant>(0, 3, 7);
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("read" as const), who }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), who, again: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("grant" as const), who, side: fc.constantFrom("gateway" as const, "owner" as const), level }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("link" as const), who, version: fc.constantFrom(0, 4, 5) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("phone" as const), scopes: fc.constantFrom(3n, 7n, 15n) }) },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

// The oracle states the rule directly: a call reaches an owner only while the
// phone's pairing, the gateway's policy, the owner's own policy and both
// builds allow it. Pairing is the phone's only approval. The oracle shares no code with the bridge or the owner.
async function run(steps: readonly Step[]) {
  const t = await topology();
  const links = await Promise.all(t.owners.map(async owner => {
    t.gateway.grants.set(owner.id, 7);
    owner.grants.set(t.gateway.id, 7);
    return link(t.gateway, owner, 5);
  }));
  const model = {
    scopes: 7n,
    owners: [0, 1].map(() => ({ version: 5, gateway: 7 as Grant, owner: 7 as Grant, sent: [] as number[] })),
  };
  let active = await phone(t.gateway, t.reads, model.scopes);
  let sequence = 0;
  const expected = (index: 0 | 1, need: 3 | 7) => {
    const owner = model.owners[index]!;
    // This phone's own limits come first. They reveal nothing about an owner.
    if ((Number(model.scopes) & need) !== need) return E.ERR_SCOPE_DENIED;
    // A computer this gateway may not list looks like one that is not there.
    if (!owner.version || (owner.gateway & 3) !== 3) return E.ERR_PEER_OFFLINE;
    const grant = owner.gateway & owner.owner;
    return owner.version >= 5 && (grant & need) === need ? 0 : E.ERR_SCOPE_DENIED;
  };
  for (const action of steps) {
    if (action.kind === "phone") {
      model.scopes = action.scopes;
      active.close();
      t.reads.closed(active.session);
      active = await phone(t.gateway, t.reads, action.scopes, active.user);
    } else {
      const index = action.who, owner = t.owners[index]!, row = model.owners[index]!;
      if (action.kind === "grant") {
        row[action.side] = action.level;
        if (action.side === "gateway") t.gateway.grants.set(owner.id, action.level);
        else owner.grants.set(t.gateway.id, action.level);
        t.refresh();
      } else if (action.kind === "link") {
        links[index]?.close();
        row.version = action.version;
        if (action.version) links[index] = await link(t.gateway, owner, action.version);
        t.refresh();
      } else if (action.kind === "read") {
        const want = expected(index, 3);
        const page = readHistory(active.viewer, { ...thread, remote: owner.id });
        expect(await code(page), JSON.stringify(action)).toBe(want);
        if (!want) expect(transcriptItems((await page).get(1))[0]!.get(3)).toBe("Hello from " + owner.id);
      } else {
        const repeat = action.again && row.sent.length;
        const n = repeat ? row.sent.at(-1)! : ++sequence;
        const want = expected(index, 7);
        expect(await code(send(active.viewer, owner.id, n)), JSON.stringify(action)).toBe(want);
        if (!want && !repeat) row.sent.push(n);
        const known = row.sent.includes(n);
        expect(await code(lookup(active.viewer, owner.id, n))).toBe(want || (known ? 0 : E.ERR_RESOURCE_NOT_FOUND));
      }
    }
    // No refusal, repeat or reconnect ever adds a turn, on any computer.
    expect(t.gateway.submitted).toEqual([]);
    t.owners.forEach((owner, i) => expect(owner.submitted).toEqual(model.owners[i]!.sent.map(n => "reply " + n)));
    // The list promises exactly what a call would then allow.
    const access = t.gateway.connectBridge.threadAccess(active.session);
    t.owners.forEach((owner, i) => {
      const { version, gateway } = model.owners[i]!;
      const grant = version >= 5 ? gateway & Number(model.scopes) & 7 : 0;
      expect(access.get(owner.id) ?? 0).toBe(grant);
    });
  }
  active.close();
  for (const entry of links) entry.close();
}

const both = (make: (who: 0 | 1) => Step[]) => [make(0), make(1)].flat();
it("reaches a thread only where every authority allows it, and sends each reply once", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 24 }), run), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
    examples: [
      [both(who => [{ kind: "read", who }, { kind: "send", who, again: false }, { kind: "send", who, again: true }])],
      // Revocation on either side, and a downgrade that keeps reads.
      [both(who => [
        { kind: "send", who, again: false }, { kind: "grant", who, side: "owner", level: 3 },
        { kind: "read", who }, { kind: "send", who, again: true }, { kind: "send", who, again: false },
        { kind: "grant", who, side: "gateway", level: 0 }, { kind: "read", who },
      ])],
      // Offline, back online, then an older build.
      [both(who => [
        { kind: "send", who, again: false }, { kind: "link", who, version: 0 }, { kind: "read", who },
        { kind: "send", who, again: true }, { kind: "link", who, version: 5 }, { kind: "send", who, again: true },
        { kind: "link", who, version: 4 }, { kind: "read", who },
      ])],
      [[{ kind: "phone", scopes: 3n }, { kind: "read", who: 0 }, { kind: "send", who: 0, again: false },
        { kind: "read", who: 1 }, { kind: "phone", scopes: 15n }, { kind: "read", who: 1 }]],
    ],
  });
}, 20000);

async function connected() {
  const t = await topology();
  const links = [];
  for (const owner of t.owners) {
    t.gateway.grants.set(owner.id, 7);
    owner.grants.set(t.gateway.id, 7);
    links.push(await link(t.gateway, owner, 5));
  }
  return { ...t, links, active: await phone(t.gateway, t.reads, 7n) };
}

it("tells the open thread about its own owner's changes, and about losing that owner", async () => {
  const { owners, links, active, refresh } = await connected();
  const [first, second] = owners;
  const target = { ...thread, remote: first!.id };
  await readHistory(active.viewer, target);
  second!.state.changed();
  first!.state.text = "Fresh";
  first!.state.changed();
  await vi.waitFor(() => expect(active.changed).toHaveBeenCalledWith(true));
  const page = await readHistory(active.viewer, target);
  expect(transcriptItems(page.get(1))[0]!.get(3)).toBe("Fresh");
  // A second change after the reread proves the feed was bound again.
  active.changed.mockClear();
  first!.state.changed();
  await vi.waitFor(() => expect(active.changed).toHaveBeenCalledWith(true));
  await readHistory(active.viewer, target);
  active.changed.mockClear();
  links[0]!.close();
  refresh();
  await vi.waitFor(() => expect(active.changed).toHaveBeenCalledWith(true));
  expect(await code(readHistory(active.viewer, target))).toBe(E.ERR_PEER_OFFLINE);
  // Losing one computer never ends the phone's session or the other one.
  expect(active.closed).not.toHaveBeenCalled();
  expect(await code(readHistory(active.viewer, { ...thread, remote: second!.id }))).toBe(0);
});

it.each(["owner", "gateway"] as const)("ends an open thread's feed when the %s revokes it", async side => {
  const { gateway, owners: [owner], active, refresh } = await connected();
  await readHistory(active.viewer, { ...thread, remote: owner!.id });
  await new Promise(resolve => setTimeout(resolve, 20));
  if (side === "owner") owner!.grants.set(gateway.id, 0);
  else gateway.grants.set(owner!.id, 0);
  refresh();
  await vi.waitFor(() => expect(active.changed).toHaveBeenCalledWith(true));
  expect(await code(readHistory(active.viewer, { ...thread, remote: owner!.id })))
    .toBe(side === "gateway" ? E.ERR_PEER_OFFLINE : E.ERR_SCOPE_DENIED);
  expect(active.closed).not.toHaveBeenCalled();
});

it("submits at most once when the owner drops during a reply, and recovers only by lookup", async () => {
  const { gateway, owners: [owner], links, active, refresh } = await connected();
  const submit = owner!.owner.replies!.submit;
  owner!.owner.replies!.submit = async (...args) => {
    const receipt = await submit(...args);
    links[0]!.close();
    return receipt;
  };
  expect(await code(send(active.viewer, owner!.id, 1))).toBe(E.ERR_PEER_DISCONNECTED);
  expect(owner!.submitted).toEqual(["reply 1"]);
  await link(gateway, owner!, 5);
  refresh();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(owner!.submitted).toEqual(["reply 1"]);
  expect((await lookup(active.viewer, owner!.id, 1)).get(4)).toBe("dispatched");
  expect(owner!.submitted).toEqual(["reply 1"]);
});

it.each(["history", "dispatch", "receipt"] as const)("keeps the phone's session when another computer never answers a %s", async call => {
  const { owners: [owner, other], active } = await connected();
  const stalled = new Promise<never>(() => {});
  owner!.owner.read = () => stalled;
  owner!.owner.replies!.submit = () => stalled;
  owner!.owner.replies!.get = () => stalled;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const result = code(call === "history" ? readHistory(active.viewer, { ...thread, remote: owner!.id })
    : call === "dispatch" ? send(active.viewer, owner!.id, 1) : lookup(active.viewer, owner!.id, 1));
  for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toBe(E.ERR_DEADLINE_EXCEEDED);
  vi.useRealTimers();
  expect(active.closed).not.toHaveBeenCalled();
  expect(await code(readHistory(active.viewer, { ...thread, remote: other!.id }))).toBe(0);
});

it("ignores the circuit offers that builds 1.6.32 to 1.6.35 still send", async () => {
  const { owners: [owner], links, active } = await connected();
  const offer = tuple(ownerIds[0], "K".repeat(43), "Laptop", 7);
  const frame = { lane: 4, frameType: 7, streamId: 1, flags: 0, payload: encodeCbor(tuple(1, [offer])) } as const;
  links[0]!.server.send(frame);
  links[0]!.client.send(frame);
  active.session.send(frame);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(await code(readHistory(active.viewer, { ...thread, remote: owner!.id }))).toBe(0);
  expect(active.closed).not.toHaveBeenCalled();
  expect(links[0]!.server.signal.aborted || links[0]!.client.signal.aborted).toBe(false);
});

it("keeps receipts apart when two gateways attest the same phone", async () => {
  const { owners: [owner], active } = await connected();
  const other = await topology("00000000-0000-4000-8000-000000000009", []);
  other.gateway.grants.set(owner!.id, 7);
  owner!.grants.set(other.gateway.id, 7);
  await link(other.gateway, owner!, 5);
  const second = await phone(other.gateway, other.reads, 7n, active.user);
  await send(active.viewer, owner!.id, 1);
  expect([...owner!.receipts.keys()]).toEqual(["phone:" + active.user.id + "@" + gatewayId + "/" + requestId(1)]);
  expect(await code(lookup(second.viewer, owner!.id, 1))).toBe(E.ERR_RESOURCE_NOT_FOUND);
  expect(await code(lookup(active.viewer, owner!.id, 1))).toBe(0);
});

it("carries only reads, text replies and their receipts to another owner", async () => {
  const { owners: [owner], active, reads, gateway } = await connected();
  const refused = [
    createThreadDispatch(owner!.id, requestId(1), 1, "codex"),
    todoResolveDispatch(owner!.id, thread, requestId(2), 1, "todo", 1),
    // Another owner's command cannot be addressed through this route.
    turnDispatch(ownerIds[1], tuple(thread.id, thread.backend), requestId(3), 1, "Wrong owner"),
  ];
  for (const params of refused) {
    expect(await code(active.viewer.read("command.dispatch", await params, owner!.id))).toBe(E.ERR_SCOPE_DENIED);
  }
  // A stranger and a computer that is not connected are indistinguishable.
  const unknown = "00000000-0000-4000-8000-00000000000a";
  expect(await code(readHistory(active.viewer, { ...thread, remote: unknown }))).toBe(E.ERR_PEER_OFFLINE);
  expect(await code(readHistory(active.viewer, { ...thread, remote: gatewayId }))).toBe(E.ERR_SCOPE_DENIED);
  // A phone that never passed the gateway's verified ingress cannot route.
  const unverified = await phone(gateway, reads, 7n, undefined, false);
  expect(unverified.viewer.routing).toBe(false);
  expect(owner!.submitted).toEqual([]);
});

it("refuses a phone origin the authenticated gateway did not attest", async () => {
  const { owners: [owner], links, active } = await connected();
  const target = tuple(thread.id, thread.backend);
  const attested = "phone:" + active.user.id;
  const sent = vi.spyOn(links[0]!.server, "send");
  const stranger = "device-" + "B".repeat(43);
  const routes: [string[], string | undefined, bigint, boolean][] = [
    [[active.user.id, gatewayId], attested, 7n, true],
    [[active.user.id, gatewayId], undefined, 7n, false],
    [[active.user.id, gatewayId], "phone:" + stranger, 7n, false],
    [[active.user.id, ownerIds[1]], attested, 7n, false],
    [[active.user.id], attested, 7n, false],
    [[active.user.id, ownerIds[1], gatewayId], attested, 7n, false],
    [[active.user.id, gatewayId], attested, 1n, false],
  ];
  for (const [index, [path, caller, mask, allowed]] of routes.entries()) {
    sent.mockClear();
    const streamId = 100001 + index * 2;
    links[0]!.client.send({ lane: 2, streamId, frameType: 1, flags: 0, payload: encodeCbor(tuple("thread.history", 5000,
      tuple(target, 10), undefined, tuple(owner!.id, path, mask, caller))) });
    await vi.waitFor(() => expect(sent.mock.calls.some(([frame]) => frame.lane === 2 && frame.streamId === streamId)).toBe(true));
    const reply = sent.mock.calls.map(([frame]) => frame).find(frame => frame.lane === 2)!;
    expect(reply.frameType, String(index)).toBe(allowed ? 2 : 3);
  }
});

it("keeps one stalled computer's reads from using up another computer's", async () => {
  const { gateway, reads, owners: [stalled, other], active } = await connected();
  stalled!.owner.read = () => new Promise(() => {});
  const phones = [active, await phone(gateway, reads, 7n)];
  // Each call holds a slot until its own deadline.
  for (const { viewer } of phones) for (let i = 0; i < 4; i++) {
    void viewer.read("thread.history", tuple(tuple(thread.id, thread.backend), 10), stalled!.id).catch(() => {});
  }
  const third = await phone(gateway, reads, 7n);
  await vi.waitFor(async () => expect(await code(readHistory(third.viewer, { ...thread, remote: stalled!.id }))).toBe(E.ERR_OVERLOADED_BUSY));
  expect(await code(readHistory(third.viewer, { ...thread, remote: other!.id }))).toBe(0);
});

it("shows every character of a long message, whatever script it uses", async () => {
  const { owners: [owner], active } = await connected();
  // The owner cuts a message into segments of at most 10,000 UTF-16 units.
  const unit = fc.constantFrom("a", "é", "日", "😀", "\ud800");
  await fc.assert(fc.asyncProperty(fc.array(unit, { minLength: 1, maxLength: 5 }), fc.integer({ min: 1, max: 14000 }), async (units, length) => {
    const text = owner!.state.text = units.join("").repeat(Math.ceil(length / units.length)).slice(0, length);
    const rows = transcriptItems((await readHistory(active.viewer, { ...thread, remote: owner!.id })).get(1));
    expect(rows.map(row => row.get(3) === text.toWellFormed())).toEqual([true]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5), examples: [[["é"], 10001], [["a", "😀"], 10001]] });
});

const move = fc.constantFrom("connect" as const, "disconnect" as const, "read" as const);
/** The phone's own list code. A computer may come or go at any step of a read. */
async function follow(moves: readonly ("connect" | "disconnect" | "read")[]) {
  const t = await topology();
  const [owner] = t.owners;
  t.gateway.grants.set(owner!.id, 7);
  owner!.grants.set(t.gateway.id, 7);
  onTestFinished(t.gateway.connectBridge.onSummaryPolicyChanged(() => t.reads.refreshDashboard()));
  let gate = Promise.withResolvers<void>();
  t.gateway.state.indexed = () => gate.promise;
  const user = device();
  const refused: number[] = [];
  let shown: GatewayWindow | undefined, stop = false;
  let current: Awaited<ReturnType<typeof phone>> | undefined;
  const dial = async () => {
    const active = current = await phone(t.gateway, t.reads, 7n, user);
    let ended = false;
    await gatewaySession({ id: t.gateway.id } as Pairing, active.viewer, {
      active: () => !ended && !stop, retained: () => shown,
      invalidate() { shown = undefined; }, publish(view) { shown = view; },
      fail(error) {
        ended = true;
        // The app shows "Access removed" for this code and never retries.
        if ((error as ReadError).code === E.ERR_SCOPE_DENIED) return void refused.push(E.ERR_SCOPE_DENIED);
        active.close();
        setTimeout(() => void dial(), 1);
      },
    }).start();
  };
  void dial();
  let entry: Awaited<ReturnType<typeof link>> | undefined;
  for (const next of moves) {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (next === "connect") entry ??= await link(t.gateway, owner!, 5);
    else if (next === "disconnect") { entry?.close(); entry = undefined; }
    else { gate.resolve(); gate = Promise.withResolvers(); }
  }
  gate.resolve();
  t.gateway.state.indexed = async () => {};
  await vi.waitFor(() => expect({ refused, listed: shown?.items.size }).toEqual({ refused: [], listed: 1 }), 3000);
  stop = true;
  current?.close();
  entry?.close();
}

it("never reports lost access while computers come and go during a list read", async () => {
  await fc.assert(fc.asyncProperty(fc.array(move, { minLength: 1, maxLength: 8 }), follow), {
    numRuns: Number(process.env.MBT_RUNS ?? 4),
    examples: [
      // A computer connects during the phone's first read.
      [["connect"]],
      // Another change arrives while the list is being rebuilt.
      [["read", "connect", "disconnect"]],
    ],
  });
}, 20000);
