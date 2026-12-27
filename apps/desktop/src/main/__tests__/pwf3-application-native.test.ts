import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import type { DirectoryRow } from "@pwragent/owner-core/owner-directory";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { body, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { StoredCommand } from "@pwragent/owner-core/pwf3-command-receipts";
import { FEDERATION_PROTOCOL_VERSION, type FederationCapability, type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { historySegments } from "../app-server/pwf3-history-projection";
import type { SearchIndex } from "../app-server/pwf3-search-projection";
import { replacementPages } from "../federation/federation-replacement-pages";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

const thread = { threadId: "t", backend: "codex" };
const query = { scope: { kind: "thread", thread }, query: "go", limit: 5 } as const;
const hit = { thread, turnId: "old", itemId: "a", excerpt: "go" };
const signal = new AbortController().signal;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
const lookup = { tag: "turn.queue", owner: "owner", requestId: "id", target: thread } as const;
const active = { tag: "turn.active", selector: thread } as const;
const payloadHash = createHash("sha256").update(encodeCbor(tuple(
  "turn.queue", "owner", undefined, undefined, undefined, tuple("t", "codex"), tuple("go"),
))).digest();

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function network(routed: boolean, index: SearchIndex = async function* () { yield hit; }, viewerId = "viewer", directories = false) {
  const root = mkdtempSync(join(tmpdir(), "pwf3-native-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const records = new Map<string, StoredCommand>();
  let seq = 0n;
  const turnActive = vi.fn<OwnerQueries["turnActive"]>(async () => ({ turnId: "old" }));
  const turnQueue = vi.fn<OwnerCommands["turnQueue"]>(async (_target, _input, _context, work) => ({
    state: "dispatched", result: { queueEntryId: work.queueEntryId! },
  }));
  const domain = new DomainDispatcher("owner", {
    transaction: run => run(), read: key => records.get(key), readLegacy: () => undefined,
    writeLegacy() { throw new Error(); }, pruneExpired() {},
    write: (key, value) => { records.set(key, value); },
    snapshot: () => ({ epoch: 1n, seq }), advance: () => ({ epoch: 1n, seq: ++seq }),
  }, { turnActive } as unknown as OwnerQueries, { turnQueue } as unknown as OwnerCommands);
  const turns = ["old", "new"].map(turnId => ({ turnId, items: historySegments([
    { role: "assistant", origin: "owner", content: "go", itemId: "a", offset: 0 },
  ]) }));
  const capture = vi.fn(async () => ({
    snapshotId: "v1", snapshot: { epoch: 1n, seq: 2n }, length: turns.length,
    at: (i: number) => turns[i]!, indexOf: (id: string) => turns.findIndex(turn => turn.turnId === id),
  }));
  const historySearch = vi.fn((_viewer: string) => ({ capture, index }));
  const methods: string[] = [];
  let bytes = 0;
  const capabilities: FederationCapability[] = ["thread_navigation", "thread_detail", "turn_control", "gateway_relay", "federated_search"];
  function node(local: string) {
    const policy = new ProductionPolicy();
    const carrier = policy.build({
      readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    } as Parameters<typeof policy.build>[0], local, root, [], pin => pin)!;
    const routes = new Map<string, string>();
    const revoked = new Set<string>();
    const grants = new Map<string, FederationCapability[]>();
    const manage = new Set<string>();
    const allowThreadManage = vi.fn((peer: string) => manage.has(peer));
    const installed: string[][] = [];
    const runtime = Object.assign(new DesktopFederationRuntime(), {
      localInstanceId: local, gatewayInstanceId: routed ? "gateway" : "owner", remotePeerRoutes: routes,
      router: {
        getConnection: (id: string) => routes.get(id) === id ? { peerId: id, wireVersion: 3, capabilities } : undefined,
        listConnections: () => [],
      },
      store: () => ({ getPeer: () => undefined, listPeers: () => [] }),
      scheduleOutpostModelProxyReconcileIfConfigured() {}, publishPeerStatus() {},
      celestialIconFor: () => undefined,
    }) as unknown as {
      installNativeDirectory(peer: string, rows: readonly PeerDirectoryEntry[], removes?: readonly string[]): void;
      visiblePeers(): DirectoryRow["peer"][];
    };
    const app = bindApplication(policy, carrier, {
      ...(directories && { installDirectory(peer: string, rows: readonly PeerDirectoryEntry[], removes?: readonly string[]) {
        installed.push(rows.map(row => row.peerId));
        runtime.installNativeDirectory(peer, rows, removes);
      } }),
      originRoot: join(root, local), directory: () => [], resourceCheckoutProtocol: () => undefined,
      allowThreadManage, full: () => true, capabilities: id => grants.get(id) ?? capabilities,
      routing: {
        local, next: id => routes.get(id), revoked: id => revoked.has(id),
        source: (id, via) => routes.get(id) === via ? grants.get(id) ?? capabilities : undefined,
      },
      callbacks: () => ({ onEnvelope: vi.fn() }), connected() {}, disconnected() {},
      todos: async () => [], dependencies: async () => [],
      permissions: () => ({ remoteShells: false, portForwarding: false, filePush: false }),
      services() { throw new Error(); }, pty: () => undefined, output() {},
      ...(local === "owner" && { historySearch, domain }),
    });
    onTestFinished(() => app.dispose());
    if (directories) Object.assign(runtime, { application: app });
    return { app, carrier, policy, routes, revoked, grants, manage, allowThreadManage, identity: identity(local), installed, runtime };
  }
  type Node = ReturnType<typeof node>;
  async function link(left: Node, right: Node) {
    let hold = false;
    let release: (() => void) | undefined;
    const port = (remote: () => Session, owner: boolean) => ({
      pause() {}, resume() {}, close() {},
      write(data: Buffer, done: () => void) {
        bytes += data.length;
        queueMicrotask(() => {
          remote().receive(data);
          if (owner && hold) release = done;
          else done();
        });
      },
    });
    function connect(here: Node, there: Node, remote: () => Session, dial = false) {
      here.routes.set(there.identity.id, there.identity.id);
      return new Session(port(remote, !dial), {
        ...here.carrier, identity: here.identity, pins: () => [there.identity], scopes: 8191n, receiveScopes: 8191n,
        async handle(frame, abort, session) {
          if (frame.lane === 2 && frame.frameType === 1) methods.push(String(body(frame.payload).get(1)));
          await here.carrier.handle(frame, abort, session);
        },
      }, dial ? there.identity : undefined);
    }
    const b: Session = connect(right, left, () => a);
    const a: Session = connect(left, right, () => b, true);
    await tick();
    return {
      client: a, server: b,
      block() { hold = true; },
      unblock() {
        hold = false;
        expect(release).toBeDefined();
        release!();
      },
    };
  }
  const viewer = node(viewerId);
  const owner = node("owner");
  const gateway = routed ? node("gateway") : undefined;
  const last = await link(gateway ?? viewer, owner);
  const first = gateway ? await link(viewer, gateway) : last;
  if (gateway) {
    if (!directories) viewer.routes.set("owner", "gateway");
    owner.routes.set(viewerId, "gateway");
  }
  async function unrelated(id = "other") {
    const other = node(id);
    const { client } = await link(viewer, other);
    return { app: other.app, client };
  }
  return { app: viewer.app, viewer, link, unrelated, owner, gateway, inbound: last.server, last, first, capture, historySearch, methods, turnActive, turnQueue,
    bytes: () => bytes, turns };
}

it("requires both current routed grants when reading a reviewed start receipt", async () => {
  const { app, owner, gateway } = await network(true);
  const client = app.domain("owner")!;
  const receipt = { ...lookup, tag: "todo.action", target: { kind: "thread", thread } } as const;
  gateway!.manage.add("viewer");
  owner.manage.add("viewer");
  owner.manage.add("gateway");
  for (const [peer, allowed] of [["gateway", false], ["gateway", true], ["viewer", false], ["viewer", true]] as const) {
    if (allowed) owner.manage.add(peer);
    else owner.manage.delete(peer);
    const result = await client.receipt(receipt, 3000, signal);
    expect(result).toMatchObject({ ok: false, error: { code: allowed ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_SCOPE_DENIED } });
  }
});

it("skips the Daybreak policy lookup on unrelated reads", async () => {
  const { app, owner } = await network(false);
  const client = app.domain("owner")!;
  owner.allowThreadManage.mockClear();
  expect(await client.read(active, 3000, signal)).toMatchObject({ ok: true });
  expect(owner.allowThreadManage).not.toHaveBeenCalled();
});

it.each([false, true])("negotiates only native history, search and domain operations (routed %s)", async routed => {
  const net = await network(routed);
  const history = net.app.history("owner")!;
  const domain = net.app.domain("owner")!;
  expect(await history.read({ thread, limit: 1 }, 3000, signal)).toMatchObject({ ok: true, value: { turns: [net.turns[1]] } });
  expect(await history.readTurnAssistantReply({ thread, turnId: "old", beforeTurnId: "new", text: "go" }, 3000, signal))
    .toEqual({ ok: true, value: net.turns[0].items });
  const consume = vi.fn();
  expect(await history.callStream(query, 3000, signal, consume)).toEqual({ ok: true, value: { count: 1 } });
  expect(consume).toHaveBeenCalledWith(hit);
  expect(net.historySearch).toHaveBeenCalledWith("viewer");
  expect(await domain.read(active, 3000, signal)).toEqual({ ok: true, value: { turnId: "old" } });
  const command = { ...lookup, typedInput: { input: "go" }, payloadHash, createdAtMs: BigInt(Date.now()) };
  const result = await domain.dispatch(command, 3000, signal);
  expect(result).toMatchObject({ ok: true, value: { state: "dispatched" } });
  expect(await domain.receipt(lookup, 3000, signal)).toEqual(result);
  expect(net.turnQueue.mock.calls[0][2]).toMatchObject({ authenticatedOrigin: "viewer" });
  expect(net.methods).toEqual(["thread.history", "thread.history", "search.content", "domain.read",
    "command.dispatch", "command.receipt"].flatMap(method => routed ? [method, method] : [method]));
  expect(await domain.dispatch({ ...command, callerScope: "phone:device-other" }, 3000, signal)).toMatchObject(denied);
  expect(net.turnQueue).toHaveBeenCalledTimes(1);
});

it.each([false, true])("intersects live viewer grants and rejects stale reverse paths (routed %s)", async routed => {
  const { app, owner, capture, turnActive, methods } = await network(routed);
  const domain = app.domain("owner")!;
  const history = app.history("owner")!;
  for (const nav of [false, true]) {
    for (const detail of [false, true]) {
      const caps: FederationCapability[] = [];
      if (nav) caps.push("thread_navigation");
      if (detail) caps.push("thread_detail");
      owner.grants.set("viewer", caps);
      const page = await history.read({ thread, limit: 1 }, 3000, signal);
      expect(page).toMatchObject(nav && detail ? { ok: true } : denied);
      expect(await history.callStream(query, 3000, signal, vi.fn())).toMatchObject(denied);
      expect(await domain.read(active, 3000, signal)).toMatchObject(denied);
      expect(await domain.receipt(lookup, 3000, signal)).toMatchObject(denied);
    }
  }
  owner.grants.clear();
  if (routed) owner.routes.set("viewer", "other");
  else owner.revoked.add("viewer");
  expect(await domain.read(active, 3000, signal)).toMatchObject(denied);
  expect(await history.read({ thread, limit: 1 }, 3000, signal)).toMatchObject(denied);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(turnActive).not.toHaveBeenCalled();
  expect(methods).not.toContain("federation.envelope");
});

it.each(["cancel", "direct", "owner", "gateway"])("interrupts only the affected search (%s)", async mode => {
  const started = Promise.withResolvers<AbortSignal>();
  const stopped = Promise.withResolvers<void>();
  const { app, owner, gateway, inbound, methods } = await network(mode === "owner" || mode === "gateway", async function* (_, abort) {
    yield hit;
    started.resolve(abort);
    await new Promise<void>(resolve => abort.addEventListener("abort", () => resolve(), { once: true }));
    stopped.resolve();
  });
  const abort = new AbortController();
  const consume = vi.fn();
  const pending = app.history("owner")!.callStream(query, 3000, abort.signal, consume);
  const producer = await started.promise;
  await tick();
  expect(consume).toHaveBeenCalledExactlyOnceWith(hit);
  if (mode === "cancel") abort.abort();
  else {
    const router = mode === "gateway" ? gateway! : owner;
    router.grants.set("viewer", ["thread_navigation", "thread_detail", "turn_control"]);
    router.policy.refresh();
  }
  expect(await pending).toMatchObject(mode === "cancel" ? { error: { code: E.ERR_CANCELLED } } : denied);
  await stopped.promise;
  expect(producer.aborted).toBe(true);
  expect(inbound.signal.aborted).toBe(false);
  expect(await app.domain("owner")!.read(active, 3000, signal)).toMatchObject({ ok: true });
  expect(methods).not.toContain("federation.envelope");
});

it.each([false, true])("replays only the selected producer and recovers expired cursors (routed %s)", async routed => {
  const { app, owner, methods, bytes, unrelated } = await network(routed);
  const target = { topic: "thread", owner: "owner", scope: thread };
  const event = (turnId: string) => ({ turnId, items: [] });
  type Turn = ReturnType<typeof event>;
  const log = () => new ReplayLog<Turn, string[]>([], (state, turn) => [...state, turn.turnId], 1, 9n);
  const selected = log();
  const other = log();
  owner.app.subscriptions.register("viewer", target, selected);
  owner.app.subscriptions.register("other", target, other);
  (await unrelated()).app.subscriptions.register("viewer", { ...target, owner: "other" }, other);
  const read = vi.fn(async () => selected.snapshot());
  const failed = vi.fn();
  const view = app.subscriptions.create<string[], Turn>({
    ...target, read, failed, apply: (state, batch) => state.concat(batch.events.map(turn => turn.turnId)),
  });
  await view.resume();
  await tick();
  const before = bytes();
  other.append(event("foreign"));
  await tick();
  expect(bytes()).toBe(before);
  selected.append(event("1"));
  await tick();
  expect(view.current).toEqual(selected.snapshot());
  view.suspend();
  await tick();
  selected.append(event("2"));
  await view.resume();
  await tick();
  expect(view.current).toEqual(selected.snapshot());
  expect(read).toHaveBeenCalledTimes(1);
  view.suspend();
  await tick();
  selected.append(event("3"));
  selected.append(event("4"));
  await view.resume();
  await tick();
  expect(view.current).toEqual(selected.snapshot());
  expect(read).toHaveBeenCalledTimes(2);
  owner.revoked.add("viewer");
  owner.app.refreshNative();
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
  const after = bytes();
  selected.append(event("5"));
  await tick();
  expect(bytes()).toBe(after);
  expect(view.cursor).toEqual({ epoch: 9n, seq: 4n });
  expect(methods).toEqual([]);
});

it.each([false, true])("routes events.subscribe by owner, topic and scope (routed %s)", async routed => {
  const { app, owner, gateway, bytes, methods } = await network(routed);
  const target = { owner: "owner", topic: "git", scope: { dirId: "repo" } };
  const update = { dirId: "repo", path: "/repo", gitFlags: 0, ahead: 0, behind: 0,
    branchCount: 1, commitCount: 2, gitRev: new Uint8Array(16) };
  type Git = typeof update;
  const log = new ReplayLog<Git, number>(0, n => n + 1);
  owner.app.subscriptions.register("viewer", target, log);
  const failed = vi.fn();
  const view = app.subscriptions.create<number, Git>({
    ...target, failed, read: async () => log.snapshot(), apply: (count, batch) => count + batch.events.length,
  });
  await view.resume();
  await tick();
  log.append(update);
  await tick();
  expect(view.current).toEqual(log.snapshot());
  const router = gateway ?? owner;
  router.revoked.add("viewer");
  router.app.refreshNative();
  await tick();
  expect(failed).toHaveBeenCalledWith(E.ERR_SCOPE_DENIED);
  const before = bytes();
  log.append(update);
  await tick();
  expect(bytes()).toBe(before);
  expect(methods).toEqual([]);
});

it.each([false, true])("retains only the authenticated device namespace (routed %s)", async routed => {
  const { app, gateway, turnQueue, methods } = await network(routed, undefined, "device-key");
  const domain = app.domain("owner")!;
  const callerScope = "phone:device-key";
  const command = { ...lookup, callerScope, typedInput: { input: "go" }, payloadHash, createdAtMs: BigInt(Date.now()) };
  expect(await domain.dispatch({ ...command, callerScope: "phone:device-other" }, 3000, signal)).toMatchObject(denied);
  expect(turnQueue).not.toHaveBeenCalled();
  if (gateway) {
    gateway.grants.set("device-key", ["thread_navigation", "thread_detail"]);
    expect(await domain.dispatch(command, 3000, signal)).toMatchObject(denied);
    expect(turnQueue).not.toHaveBeenCalled();
    gateway.grants.set("device-key", ["thread_navigation", "thread_detail", "turn_control"]);
  }
  const receipt = await domain.dispatch(command, 3000, signal);
  expect(receipt).toMatchObject({ ok: true, value: { state: "dispatched" } });
  expect(turnQueue.mock.calls[0][2]).toMatchObject({
    authenticatedOrigin: "device-key", callerNamespace: callerScope, grants: 23n,
  });
  expect(await domain.receipt(lookup, 3000, signal)).toMatchObject(denied);
  expect(await domain.receipt({ ...lookup, callerScope }, 3000, signal)).toEqual(receipt);
  expect(methods).not.toContain("federation.envelope");
});

function singleGatewayDirectory(owner: Awaited<ReturnType<typeof network>>["owner"]) {
  const gateway = { peerId: "gateway", capabilities: ["gateway_relay"] };
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    application: owner.app, localInstanceId: "owner", gatewayInstanceId: "gateway",
    remotePeerRoutes: owner.routes,
    router: {
      getConnection: (id: string) => id === "gateway" ? gateway : undefined,
      listConnections: () => [gateway],
    },
    safeListStoredPeersMap: () => new Map(),
    scheduleOutpostModelProxyReconcileIfConfigured() {},
    publishPeerStatus() {}, disconnectRelayedPeer() {},
  }) as unknown as { applyPeerDirectory(envelope: FederationProtocolEnvelope, source: string): boolean };
  return (present: boolean, capabilities: FederationCapability[] = ["thread_navigation", "thread_detail", "federated_search"]) => {
    const peers = present ? [{ id: "viewer", label: "Viewer", status: "connected", capabilities }] : [];
    const [params] = replacementPages(peers);
    runtime.applyPeerDirectory({
      id: "directory", kind: "notification", method: "federation.peerDirectoryPage", params,
      sourceInstanceId: "gateway", targetInstanceId: "owner", protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: Date.now(),
    }, "gateway");
    expect(owner.routes.get("viewer")).toBe(present ? "gateway" : undefined);
  };
}

it("retires a viewer's gap cursors when its reverse path is withdrawn and restored", async () => {
  const { app, owner, turns, methods } = await network(true);
  const advertise = singleGatewayDirectory(owner);
  advertise(true);
  turns[1].items = historySegments(Array.from({ length: 514 }, (_, i) => ({
    role: "assistant", origin: "owner", content: "go", itemId: String(i), offset: 0,
  })));
  const history = app.history("owner")!;
  const page = await history.read({ thread, limit: 1 }, 3000, signal);
  if (!page.ok || !page.value.gapCursor) throw new Error("Missing history gap");
  const request = { thread, limit: 1, gapCursor: page.value.gapCursor };
  expect(await history.read(request, 3000, signal)).toMatchObject({ ok: true });
  advertise(false);
  advertise(true);
  expect(await history.read(request, 3000, signal)).toMatchObject({ error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(methods).not.toContain("federation.envelope");
});

it("rechecks idle searches once per route or capability change even without a broadcast recipient", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const { app, owner } = await network(true, async function* (_, abort) {
    started.resolve(abort);
    await new Promise<void>(resolve => abort.addEventListener("abort", () => resolve(), { once: true }));
    abort.throwIfAborted();
    yield hit;
  });
  const advertise = singleGatewayDirectory(owner);
  advertise(true);
  const refresh = vi.spyOn(owner.app, "refreshNative");
  const pending = app.history("owner")!.callStream(query, 3000, signal, vi.fn());
  const producer = await started.promise;
  advertise(true);
  expect(refresh).not.toHaveBeenCalled();
  advertise(true, ["thread_navigation", "thread_detail"]);
  expect(refresh).toHaveBeenCalledOnce();
  advertise(false);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(producer.aborted).toBe(true);
  advertise(true);
  expect(await pending).toMatchObject(denied);
});

it.each(["history", "domain"])("withdraws a queued %s terminal reply behind an unrelated write", async kind => {
  const { app, owner, gateway, last, capture, turnActive } = await network(true);
  last.block();
  // Deliver the first result, but hold its transport completion. Later
  // responses are still cancellable in the owner mux.
  const direct = gateway!.app.domain("owner")!;
  expect(await direct.read(active, 3000, signal)).toMatchObject({ ok: true });
  const pending = kind === "history" ? app.history("owner")!.read({ thread, limit: 1 }, 3000, signal)
    : app.domain("owner")!.read(active, 3000, signal);
  await tick();
  expect(capture.mock.calls.length + turnActive.mock.calls.length).toBe(2);
  owner.routes.delete("viewer");
  owner.app.refreshNative();
  last.unblock();
  expect(await pending).toMatchObject(denied);
  expect(await direct.read(active, 3000, signal)).toMatchObject({ ok: true });
});

it("removes reply guards after both a successful write and cancellation in the mux", async () => {
  const { app, owner, gateway, last, turnActive } = await network(true);
  const retire = vi.spyOn(last.server, "abortReply");
  const domain = app.domain("owner")!;
  expect(await domain.read(active, 3000, signal)).toMatchObject({ ok: true });
  await tick();
  last.block();
  expect(await gateway!.app.domain("owner")!.read(active, 3000, signal)).toMatchObject({ ok: true });
  const cancel = new AbortController();
  const pending = domain.read(active, 3000, cancel.signal);
  await tick();
  expect(turnActive).toHaveBeenCalledTimes(3);
  cancel.abort();
  expect(await pending).toMatchObject({ error: { code: E.ERR_CANCELLED } });
  await tick();
  owner.routes.delete("viewer");
  owner.app.refreshNative();
  expect(retire).not.toHaveBeenCalled();
  last.unblock();
});

it("releases the queued reply guard once when closing the owner also cancels the write", async () => {
  const { app, gateway, last, capture } = await network(true);
  last.block();
  expect(await gateway!.app.domain("owner")!.read(active, 3000, signal)).toMatchObject({ ok: true });
  const released = vi.fn();
  const track = last.server.trackReply.bind(last.server);
  vi.spyOn(last.server, "trackReply").mockImplementation((id, release) => track(id, () => {
    released();
    release();
  }));
  const pending = app.history("owner")!.read({ thread, limit: 1 }, 3000, signal);
  await tick();
  expect(capture).toHaveBeenCalledOnce();
  expect(released).not.toHaveBeenCalled();
  last.server.close();
  last.client.close();
  last.unblock();
  await pending;
  expect(released).toHaveBeenCalledOnce();
});

it.each(["direct", "viewer", "owner"])("preserves a retryable disconnect after dispatch acceptance (%s link)", async link => {
  const { app, first, last, turnQueue } = await network(link !== "direct");
  turnQueue.mockImplementationOnce(async (_target, _input, _context, work) => {
    (link === "owner" ? last : first).client.close();
    return { state: "dispatched", result: { queueEntryId: work.queueEntryId! } };
  });
  const command = { ...lookup, typedInput: { input: "go" }, payloadHash, createdAtMs: BigInt(Date.now()) };
  expect(await app.domain("owner")!.dispatch(command, 3000, signal)).toMatchObject({
    ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true },
  });
  expect(turnQueue).toHaveBeenCalledOnce();
});

it.each(["direct", "viewer", "owner"])("reports subscription loss once and retains the replay cursor (%s link)", async link => {
  const { app, owner, first, last } = await network(link !== "direct");
  const target = { topic: "thread", owner: "owner", scope: thread };
  const source = new ReplayLog<{ turnId: string; items: never[] }, number>(0, n => n + 1);
  owner.app.subscriptions.register("viewer", target, source);
  const failed = vi.fn();
  const view = app.subscriptions.create({
    ...target, failed, read: async () => source.snapshot(), apply: (count, batch) => count + batch.events.length,
  });
  await view.resume();
  await tick();
  source.append({ turnId: "one", items: [] });
  await tick();
  expect(view.current).toEqual(source.snapshot());
  (link === "owner" ? last : first).client.close();
  await tick();
  expect(failed).toHaveBeenCalledExactlyOnceWith(E.ERR_PEER_DISCONNECTED);
  expect(view.cursor).toEqual(source.current);
});

it("preserves a retryable disconnect during a relayed history read", async () => {
  const { app, last, first, capture } = await network(true);
  const read = capture.getMockImplementation()!;
  capture.mockImplementationOnce(() => {
    last.client.close();
    return read();
  });
  expect(await app.history("owner")!.read({ thread, limit: 1 }, 3000, signal)).toMatchObject({
    error: { code: E.ERR_PEER_DISCONNECTED, retryable: true },
  });
  expect(first.client.signal.aborted).toBe(false);
});

it("reports a relayed read on a replaced link as a retryable disconnect", async () => {
  const { app, viewer, gateway, link, turnActive } = await network(true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  turnActive.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return { turnId: "old" };
  });
  const pending = app.domain("owner")!.read(active, 3000, signal);
  await started.promise;
  await link(viewer, gateway!);
  release.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true } });
  expect(await app.domain("owner")!.read(active, 3000, signal)).toMatchObject({ ok: true });
});

it("does not recheck unrelated subscriptions when other sessions close", async () => {
  const { app, viewer, owner, unrelated } = await network(false);
  const target = { topic: "thread", owner: "owner", scope: thread };
  const source = new ReplayLog<{ turnId: string; items: never[] }, number>(0, n => n + 1);
  owner.app.subscriptions.register("viewer", target, source);
  const failed = vi.fn();
  const views = [1, 2].map(() => app.subscriptions.create({
    ...target, failed, read: async () => source.snapshot(), apply: (count, batch) => count + batch.events.length,
  }));
  for (const view of views) await view.resume();
  const others = [await unrelated("other1"), await unrelated("other2")];
  await tick();
  const routes = vi.spyOn(viewer.routes, "get");
  for (const other of others) other.client.close();
  expect(routes).not.toHaveBeenCalledWith("owner");
  source.append({ turnId: "one", items: [] });
  await tick();
  for (const view of views) expect(view.current).toEqual(source.snapshot());
  expect(failed).not.toHaveBeenCalled();
});

it.each([false, true])("installs the requested native snapshot and only subsequent Control edits through the runtime (relay %s)", async routed => {
  const { viewer, owner, gateway, methods } = await network(routed, undefined, "viewer", true);
  const source = gateway ?? owner;
  const hop = source.identity.id;
  const publish = source.app.directoryPort("viewer")!;
  const row: DirectoryRow = {
    peer: { id: "owner", label: "Owner", status: "connected", capabilities: ["thread_navigation"], role: "client",
      permissionRole: "full", navigationQueryProtocol: 2, host: { appVersion: "3.0" } },
    features: 264n, profiles: new Map([[1, 2]]),
  };
  // Exercise both possible orderings around the initial 100 ms flush.
  if (routed) viewer.app.directoryPort(hop)!.start();
  await tick();
  expect(viewer.installed).toEqual([]);
  publish.publish({ initial: true, upserts: [row], removes: [] }, new Map());
  if (!routed) viewer.app.directoryPort(hop)!.start();
  await tick();
  expect(methods).toEqual(["collection.read"]);
  expect(viewer.installed).toEqual([["owner"]]);
  const bridge = viewer.app.navigation(hop)!;
  expect(bridge.directory?.peers.get("owner")).toMatchObject({ coreFeatures: 264n, domainProfiles: row.profiles });
  if (gateway) {
    expect(viewer.routes.get("owner")).toBe("gateway");
    expect(viewer.runtime.visiblePeers()).toMatchObject([{ id: "owner", host: { appVersion: "3.0" }, navigationQueryProtocol: 2 }]);
  }
  publish.publish({ initial: false, upserts: [{ ...row, features: 265n }], removes: [] }, new Map());
  await tick();
  expect(bridge.directory?.peers.get("owner")?.coreFeatures).toBe(265n);
  publish.publish({ initial: false, upserts: [], removes: ["owner"] }, new Map());
  await tick();
  expect(viewer.installed).toEqual([["owner"], ["owner"], []]);
  if (gateway) expect(viewer.routes.has("owner")).toBe(false);
  source.grants.set("viewer", []);
  publish.publish({ initial: false, upserts: [row], removes: [] }, new Map());
  await tick();
  expect(viewer.installed).toHaveLength(3);
  expect(methods).toEqual(["collection.read"]);
});
