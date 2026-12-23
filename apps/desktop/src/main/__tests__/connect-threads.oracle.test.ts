import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { DurableTurnReceipt } from "@pwragent/shared/contracts/durable-turn-requests";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import {
  createThreadDispatch, projectTargets, readHistory, ReadError, selectedReview, threadTodos, todoResolveDispatch,
  transcriptItems, turnDispatch, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { gatewaySession, type GatewayWindow } from "../../../../../apps/ios/gateway";
import type { Computer as Pairing } from "../../../../../apps/ios/dashboard";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ConnectActionsPort } from "../federation/connect-actions";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import type { ConnectThreadOwner } from "../federation/connect-threads";
import { ConnectReads } from "../federation/connect-reads";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { connectPhone as phone, phoneIdentity as device } from "./helpers/connect-phone";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const summaries = ["gateway_relay", "thread_navigation", "thread_detail"];
const capabilities: Record<0 | 3 | 7, string[]> = {
  0: ["thread_navigation"], 3: summaries, 7: [...summaries, "turn_control"],
};
const thread = { id: "same", backend: "codex" };
const review: PrSummary = {
  provider: "github", org: "acme", repo: "app", number: 7, title: "Review", url: "https://github.com/acme/app/pull/7",
} as PrSummary;
const observedAt = 1_800_000_000_000;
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
  const created: string[] = [], dismissed: string[] = [];
  const state = { text: "Hello from " + id, listed: true, changed: () => {}, indexed: async () => {} };
  const owner: ConnectThreadOwner & ConnectActionsPort = {
    async index() {
      await state.indexed();
      return { directories: [{ key: "/work/" + id, label: "Project " + id, path: "/work/" + id, kind: "directory" }],
        threads: state.listed ? [{
          id: thread.id, source: "codex", title: id, linkedDirectories: [], inbox: { inInbox: false }, prs: [review],
        }] : [] } as unknown as NavigationQueryIndex;
    },
    canonicalReview: async pr => pr,
    verify: async (_thread, pr) => ({ pr, fetchedAt: observedAt }),
    backends: () => [{ id: "codex", label: "Codex" }],
    async createThread({ title }) {
      created.push(title ?? "");
      return { backend: "codex", threadId: "new-" + created.length, executionMode: "default" };
    },
    todos: {
      list: () => [{ id: "card", backend: "codex", threadId: thread.id, title: "Card on " + id, kind: "reminder",
        status: "open", updatedAt: 1 } as ThreadTodo],
      async resolve({ revision }) {
        if (revision !== 1) throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        dismissed.push(id);
        return { updatedAt: 2 };
      },
      check: async () => ({ updatedAt: 2 }),
      approveCi: async () => ({ updatedAt: 2 }),
      runAction: async () => ({ updatedAt: 2 }),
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
  return { id, app, carrier, paired: new Set<string>(), connectBridge, grants, owner, receipts, submitted, created, dismissed, state,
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

const gatewayId = "00000000-0000-4000-8000-000000000000";
const ownerIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] as const;

async function topology(id = gatewayId, ids: readonly string[] = ownerIds) {
  const gateway = await computer(id);
  const owners = await Promise.all(ids.map(computer));
  const { connectBridge: bridge } = gateway;
  const reads = new ConnectReads({
    ...gateway.owner,
    gateway: {
      local: () => gateway.id, owners: active => bridge.summaryOwners(active),
      access: active => bridge.threadAccess(active), threads: (active, owner) => bridge.ownerThreads(active, owner),
      version: (active, owner) => bridge.ownerVersion(active, owner),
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

type Viewer = Awaited<ReturnType<typeof phone>>["viewer"];
// Everything a phone does on a computer beyond messages and replies, with
// the grant it needs and proof that the named computer answered.
const reads = {
  async todos(viewer: Viewer, owner: string) {
    const rows = (await threadTodos(viewer, undefined, owner)).get(6) as Map<number, unknown>[];
    expect(rows.map(row => row.get(6))).toEqual(["Card on " + owner]);
  },
  async card(viewer: Viewer, owner: string) {
    const rows = (await threadTodos(viewer, thread, owner)).get(6) as Map<number, unknown>[];
    expect(rows.map(row => row.get(1))).toEqual(["card"]);
  },
  async targets(viewer: Viewer, owner: string) {
    const rows = (await projectTargets(viewer, owner)).get(6) as Map<number, unknown>[];
    expect(rows.map(row => row.get(2))).toEqual(["Scratch", expect.stringContaining(owner)]);
  },
  async check(viewer: Viewer, owner: string) {
    // The client reports a refusal as no result. Ask the wire directly.
    const scope = tuple("exact", "summary", tuple(thread.id, thread.backend), tuple("github", "acme", "app", 7));
    await viewer.read("collection.read", tuple(1, scope, undefined, 1), owner);
    expect((await selectedReview(viewer, thread, review, owner))?.observed).toBe(observedAt);
  },
};
const writes = {
  create: (viewer: Viewer, owner: string, n: number) =>
    createThreadDispatch(owner, requestId(n), 1, "codex", undefined, undefined, "thread " + n)
      .then(params => viewer.read("command.dispatch", params, owner)),
  dismiss: (viewer: Viewer, owner: string, n: number) =>
    todoResolveDispatch(owner, thread, requestId(n), 1, "card", 1).then(params => viewer.read("command.dispatch", params, owner)),
};

const who = fc.constantFrom(0 as const, 1 as const);
const level = fc.constantFrom<Grant>(0, 3, 7);
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("read" as const), who }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), who, again: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("look" as const), who, at: fc.constantFrom("todos" as const, "card" as const, "targets" as const, "check" as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("act" as const), who, does: fc.constantFrom("create" as const, "dismiss" as const), again: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("grant" as const), who, side: fc.constantFrom("gateway" as const, "owner" as const), level }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("link" as const), who, version: fc.constantFrom(0, 4, 5, 6, 7) }) },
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
    return link(t.gateway, owner, 7);
  }));
  const model = {
    scopes: 15n,
    owners: [0, 1].map(() => ({ version: 7, gateway: 7 as Grant, owner: 7 as Grant, sent: [] as number[],
      create: [] as number[], dismiss: [] as number[] })),
  };
  let active = await phone(t.gateway, t.reads, model.scopes);
  let sequence = 0;
  const expected = (index: 0 | 1, need: 3 | 7 | 15, version = 5) => {
    const owner = model.owners[index]!;
    // This phone's own limits come first. They reveal nothing about an owner.
    if ((Number(model.scopes) & need) !== need) return E.ERR_SCOPE_DENIED;
    // A computer this gateway may not list looks like one that is not there.
    if (!owner.version || (owner.gateway & 3) !== 3) return E.ERR_PEER_OFFLINE;
    const grant = owner.gateway & owner.owner;
    // Two computers have no separate right to start a thread or run a card.
    // Turn control covers those, as it does between their desktops.
    return owner.version >= version && (grant & need & 7) === (need & 7) ? 0 : E.ERR_SCOPE_DENIED;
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
      } else if (action.kind === "look") {
        expect(await code(reads[action.at](active.viewer, owner.id)), JSON.stringify(action)).toBe(expected(index, 3, 7));
      } else if (action.kind === "act") {
        const done = row[action.does];
        const repeat = action.again && done.length;
        const n = repeat ? done.at(-1)! : ++sequence;
        const want = expected(index, 15, 7);
        expect(await code(writes[action.does](active.viewer, owner.id, n)), JSON.stringify(action)).toBe(want);
        if (!want && !repeat) done.push(n);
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
    expect([t.gateway.submitted, t.gateway.created, t.gateway.dismissed]).toEqual([[], [], []]);
    t.owners.forEach((owner, i) => expect(owner.submitted).toEqual(model.owners[i]!.sent.map(n => "reply " + n)));
    t.owners.forEach((owner, i) => {
      expect(owner.created).toEqual(model.owners[i]!.create.map(n => "thread " + n));
      expect(owner.dismissed).toEqual(model.owners[i]!.dismiss.map(() => owner.id));
    });
    // The list promises exactly what a call would then allow.
    const access = t.gateway.connectBridge.threadAccess(active.session);
    t.owners.forEach((owner, i) => {
      const { version, gateway } = model.owners[i]!;
      const grant = version >= 5 ? gateway & Number(model.scopes) & 7 : 0;
      expect(access.get(owner.id) ?? 0).toBe(grant);
      if (grant) expect(t.gateway.connectBridge.ownerVersion(active.session, owner.id)).toBe(version);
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
      // Every action, then the same requests again after a reconnect.
      [both(who => [
        { kind: "look", who, at: "todos" }, { kind: "look", who, at: "card" }, { kind: "look", who, at: "targets" },
        { kind: "look", who, at: "check" }, { kind: "act", who, does: "create", again: false },
        { kind: "act", who, does: "dismiss", again: false }, { kind: "link", who, version: 0 },
        { kind: "act", who, does: "create", again: true }, { kind: "link", who, version: 7 },
        { kind: "act", who, does: "create", again: true }, { kind: "act", who, does: "dismiss", again: true },
      ])],
      // A computer on the previous build keeps threads and replies only.
      [both(who => [
        { kind: "link", who, version: 5 }, { kind: "read", who }, { kind: "send", who, again: false },
        { kind: "look", who, at: "todos" }, { kind: "act", who, does: "create", again: false },
      ])],
      // Read-only access on either side still shows cards and live checks.
      [both(who => [
        { kind: "grant", who, side: "owner", level: 3 }, { kind: "look", who, at: "todos" }, { kind: "look", who, at: "check" },
        { kind: "act", who, does: "dismiss", again: false }, { kind: "grant", who, side: "owner", level: 7 },
        { kind: "phone", scopes: 3n }, { kind: "look", who, at: "targets" }, { kind: "act", who, does: "create", again: false },
        { kind: "phone", scopes: 7n }, { kind: "act", who, does: "create", again: false }, { kind: "phone", scopes: 15n },
      ])],
      [[{ kind: "phone", scopes: 3n }, { kind: "read", who: 0 }, { kind: "send", who: 0, again: false },
        { kind: "read", who: 1 }, { kind: "phone", scopes: 15n }, { kind: "read", who: 1 }]],
    ],
  });
}, 20000);

async function connected(version = 7) {
  const t = await topology();
  const links = [];
  for (const owner of t.owners) {
    t.gateway.grants.set(owner.id, 7);
    owner.grants.set(t.gateway.id, 7);
    links.push(await link(t.gateway, owner, version));
  }
  return { ...t, links, active: await phone(t.gateway, t.reads, 15n) };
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

it("starts a thread at most once when the owner drops, and repeats only the same request", async () => {
  const { gateway, owners: [owner], links, active, refresh } = await connected();
  const create = owner!.owner.createThread!;
  owner!.owner.createThread = async request => {
    const result = await create(request);
    links[0]!.close();
    return result;
  };
  expect(await code(writes.create(active.viewer, owner!.id, 1))).toBe(E.ERR_PEER_DISCONNECTED);
  await link(gateway, owner!, 7);
  refresh();
  await new Promise(resolve => setTimeout(resolve, 20));
  // Reconnecting sent nothing. A second tap carries the first request ID.
  expect(owner!.created).toEqual(["thread 1"]);
  const receipt = await writes.create(active.viewer, owner!.id, 1);
  expect((receipt.get(9) as Map<number, unknown>).get(1)).toBe("new-1");
  expect(owner!.created).toEqual(["thread 1"]);
});

it("explains why another computer refused an action, and only to the phone it still serves", async () => {
  const { owners: [owner], active } = await connected();
  const stale = await todoResolveDispatch(owner!.id, thread, requestId(1), 1, "card", 9);
  await expect(active.viewer.read("command.dispatch", stale, owner!.id))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT, detail: "This to-do changed. Refresh and try again." });
  expect(owner!.dismissed).toEqual([]);
});

it("runs nothing once the owner narrows access during an action", async () => {
  const { gateway, owners: [owner], active, refresh } = await connected();
  owner!.owner.backends = async () => {
    owner!.grants.set(gateway.id, 3);
    refresh();
    return [{ id: "codex", label: "Codex" }];
  };
  expect(await code(writes.create(active.viewer, owner!.id, 1))).toBe(E.ERR_SCOPE_DENIED);
  expect(owner!.created).toEqual([]);
});

it.each([5, 6])("keeps threads and replies through a gateway on CONNECT v%i", async version => {
  const { gateway, reads, owners: [owner] } = await connected();
  const { viewer, session } = await phone(gateway, reads, 15n, undefined, true, version);
  expect([viewer.routing, viewer.actions]).toEqual([true, false]);
  expect(await code(readHistory(viewer, { ...thread, remote: owner!.id }))).toBe(0);
  expect(await code(send(viewer, owner!.id, 1))).toBe(0);
  // The phone never sends an older gateway a call it does not know.
  await expect(threadTodos(viewer, undefined, owner!.id)).rejects.toThrow("Invalid PWF3 value");
  expect(gateway.connectBridge.ownerVersion(session, owner!.id)).toBe(version);
});

it.each([5, 6])("runs no action on a computer on CONNECT v%i", async version => {
  const { gateway, owners: [owner], active: { viewer, session } } = await connected(version);
  expect(viewer.actions).toBe(true);
  expect(gateway.connectBridge.ownerVersion(session, owner!.id)).toBe(version);
  expect(await code(readHistory(viewer, { ...thread, remote: owner!.id }))).toBe(0);
  expect(await code(threadTodos(viewer, undefined, owner!.id))).toBe(E.ERR_SCOPE_DENIED);
  expect(await code(writes.create(viewer, owner!.id, 1))).toBe(E.ERR_SCOPE_DENIED);
  expect(owner!.created).toEqual([]);
});

it("refuses every other operation for another owner", async () => {
  const { owners: [owner], active, reads, gateway } = await connected();
  const key = tuple(thread.id, thread.backend);
  const refused: [string, ReturnType<typeof tuple>][] = [
    // Another owner's command cannot be addressed through this route.
    ["command.dispatch", await turnDispatch(ownerIds[1], key, requestId(3), 1, "Wrong owner")],
    ["command.dispatch", await createThreadDispatch(ownerIds[1], requestId(4), 1, "codex")],
    ["command.receipt", tuple("thread.rename", owner!.id, requestId(5), key)],
    // Lists come from the gateway's view, and queues are not served to phones.
    ["collection.read", tuple(1, tuple("lens", "summary", tuple("inventory")), undefined, 50)],
    ["collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50)],
    ["collection.read", tuple(1, tuple("exact", "summary", key), undefined, 1)],
    ["collection.read", tuple(2, tuple("children", "/work"), undefined, 50)],
    ["collection.read", tuple(11, tuple("project", "/work"), undefined, 50)],
  ];
  // Hand the gateway raw frames, past every check in the phone's own client.
  const sent = vi.spyOn(active.session, "send").mockImplementation(() => {});
  for (const [index, [method, params]] of refused.entries()) {
    const streamId = 200001 + index * 2;
    await reads.handle({ lane: 2, streamId, frameType: 1, flags: 0, payload: encodeCbor(tuple(method, 5000, params,
      undefined, tuple(owner!.id, [active.user.id], 15))) }, new AbortController().signal, active.session);
    const reply = sent.mock.calls.map(([frame]) => frame).find(frame => frame.streamId === streamId);
    expect([reply?.frameType, reply && (decodeCbor(reply.payload) as unknown as { value: Map<number, unknown> }).value.get(1)],
      method + " " + index).toEqual([3, E.ERR_SCOPE_DENIED]);
  }
  sent.mockRestore();
  // A stranger and a computer that is not connected are indistinguishable.
  const unknown = "00000000-0000-4000-8000-00000000000a";
  expect(await code(readHistory(active.viewer, { ...thread, remote: unknown }))).toBe(E.ERR_PEER_OFFLINE);
  expect(await code(threadTodos(active.viewer, undefined, unknown))).toBe(E.ERR_PEER_OFFLINE);
  expect(await code(readHistory(active.viewer, { ...thread, remote: gatewayId }))).toBe(E.ERR_SCOPE_DENIED);
  // A phone that never passed the gateway's verified ingress cannot route.
  const unverified = await phone(gateway, reads, 15n, undefined, false);
  expect(unverified.viewer.routing).toBe(false);
  expect([owner!.submitted, owner!.created, owner!.dismissed]).toEqual([[], [], []]);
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
