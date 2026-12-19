import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import * as navigation from "../app-server/navigation-query-source";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { bindDesktopEngine, desktopGatewayGrants, DesktopRemoteBackend, DesktopThreadServices } from "../federation/pwf3-desktop-engine";
import { FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { RemoteProjectService } from "../federation/remote-project-service";
import { pushFederationFile } from "../federation/federation-file-push";
import { FederationFilePullReader, pullDesktopMarkdown } from "../federation/federation-file-pull";
import { TurnInputViewers } from "../federation/turn-input-viewers";
import { ProductionPolicy, trustedPeerPin } from "../federation/pwf3-production-policy";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";

type Host = Parameters<typeof bindDesktopEngine>[2];
const thread = { backend: "codex", threadId: "t" } as const;
const target = { kind: "thread", thread } as const;
const bytes = Buffer.from([0, 0xff, 12, 235]);
const signal = new AbortController().signal;

async function network(routed: boolean, queued = false, factoryGrant?: boolean) {
  const root = mkdtempSync(join(tmpdir(), "pwf3-engine-"));
  const db = StateDb.open(join(root, "db"));
  attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const methods: string[] = [];
  const received = vi.fn(async () => true);
  const submitTurn = vi.fn(async (_request: { input: { text: string; data: string }[] }) => queued ? { status: "queued" } : { status: "started", turnId: "next" });
  const renameThread = vi.fn();
  const legacy = vi.fn(() => { throw new Error("Unexpected legacy traffic"); });
  const close: (() => void)[] = [];
  onTestFinished(() => {
    for (const dispose of close) dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  function node(local: string) {
    const policy = new ProductionPolicy();
    const carrier = policy.build({
      readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    } as Parameters<typeof policy.build>[0], local, root, [], pin => pin)!;
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
    const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
    const identity = { id: local, scopes: 4095n, key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
    const caps: FederationCapability[] = [
      "gateway_relay", "thread_navigation", "thread_detail", "turn_control", "remote_project_management_v1",
      "federated_search", "turn_input_blobs", "messaging_route", "messaging_files", "file_pull", "file_push",
    ];
    if (factoryGrant !== undefined && (local === "owner" || factoryGrant)) caps.push("factory_federation_v2");
    const permissions = { filePull: true, filePullOutsideThreadDirectories: false, filePush: false, portForwarding: false, remoteShells: false };
    const threadExists = vi.fn(async () => true);
    const services = new DesktopThreadServices({
      instanceId: local, allowForwarding: () => permissions.portForwarding, threadExists,
    });
    close.push(() => services.dispose());
    const routes = new Map<string, string>();
    type Listener = Parameters<Host["desktop"]["registry"]["onEvent"]>[0];
    const listeners = new Set<Listener>();
    const turnViewers = new TurnInputViewers();
    const reads = new Map<string, Promise<void>>();
    const entries: unknown[] = [{ id: "msg", type: "message", text: "needle", role: "assistant", turn: { id: "old" } }];
    const preview = new FederationFilePullReader({
      permissions: () => permissions,
      resolveThread: async () => ({ linkedDirectories: [], projectKey: root } as never),
    });
    const screen = { cols: 80, rows: 24, seq: 1, data: "hello" };
    const writers: ((id: string, seq: number, data: Buffer) => void)[] = [];
    const ack = vi.fn();
    const terminal = async (_peer: string, _request: unknown, writer?: typeof writers[number]) => {
      if (writer) writers.push(writer);
      return { sessionId: "term", cwd: root, shell: "sh", status: "running", snapshot: { ...screen } };
    };
    const pty = {
      ack, open: terminal, snapshot: terminal, detachRawOutput() {},
      resize(_viewer: string, { cols, rows }: { cols: number; rows: number }) { Object.assign(screen, { cols, rows }); },
    } as unknown as ReturnType<Host["pty"]>;
    const desktop = {
      turnViewers, preview,
      backend: {
        setThreadReaction: vi.fn(async () => ({ ...thread, reactions: ["👍"] })),
        setThreadPin: vi.fn(async () => ({ ...thread, pinnedRank: "rank" })),
        listMcpConnections: async () => ({ connections: [] }),
        listRecentFileReferences: async () => ({ files: [{ path: join(root, "example.txt") }] }),
      },
      overlay: { readThreadPricing: async () => ({ lines: [
        { inputTokens: 3, outputTokens: 4, totalCostMicros: 5 }, { inputTokens: 7, outputTokens: 8, totalCostMicros: 9 },
      ] }) },
      checkoutCatalog: (viewer: string, offset: number) => ({
        version: 1, generation: "v1", more: offset === 0, views: [{ resource: { resourceId: viewer + offset, displayName: "CPU", allocations: [] } }],
      }),
      questions: {
        list: () => ({ questions: [{ ...thread, messageId: "q", createdAt: 10, questions: [{ title: "Continue?" }] }] }),
        listPending: () => [],
      },
      notices: async () => ({ ok: true, snapshot: { unread: [{ ...thread, id: "n", title: "Ready", deliveredAt: 11 }],
        scheduled: [], earlier: [] } }),
      reviews: { listReviews: () => ({ reviews: [{ ...thread, id: "r", updatedAt: 1, status: "open" }] }) },
      research: { listMathosSwarms: async () => ({ ok: true, swarms: [{ session: "s", swarm: "alpha" }] }) },
      factoryProjects: async () => ({ projects: [{ ownerProjectKey: "pr", label: "Example", repositoryKey: "github.com/a/b" }] }),
      factoryPeer: () => ({
        readPeerLocalItems: async () => ({ items: [{ projectKey: "pr", key: "thread:codex:t", lastActivityAt: 5,
          plan: [{ step: { id: "review" }, status: "current" }] }] }),
        readPeerPolicies: async () => ({ policies: [{ ownerProjectKey: "pr", effectiveMode: "observe" }] }),
      }),
      messagingPlatforms: async () => [{ platform: "slack", health: "connected", changedAt: 12 }],
      recents: { listModelSettingsRecents: () => [{ backend: "codex", model: "model" }] },
      projects: {
        handle: async (_viewer: string, action: string) => action === "listRoots"
          ? { action, roots: [root] }
          : action === "register" ? { action, project: { directoryKey: "persisted" } }
            : { action, folders: ["src", "test"], truncated: false },
      },
      push: { directory: () => join(root, local, "downloads"), onCompleted: vi.fn() },
      inbox: join(root, local, "inbox"), store: new SqliteCommandReceiptStore(db),
      registry: {
        getLocalFilePrivateStorageRoots: () => [],
        describeThreadMcpConnections: async () => ({ connections: [{ connectionId: "conn", displayName: "Local" }] }),
        accessAgentMemorySettings: async () => ({ content: "memory", revision: "rev" }),
        startThread: vi.fn(async () => ({ backend: "codex", threadId: "created", executionMode: "default" })),
        forkThread: vi.fn(async () => ({ backend: "codex", threadId: "fork", sourceThreadId: "created", executionMode: "default", workMode: "local" })),
        setThreadCheckoutHibernation: vi.fn(async () => ({ ...thread, keepAwake: true, hibernated: false })),
        setThreadTokenMiser: vi.fn(async () => thread),
        renameThread, submitTurn, onEvent: (fn: Listener) => { listeners.add(fn); return () => listeners.delete(fn); },
        steerTurn: async () => ({ turnId: "active" }),
        getActiveTurnForThread: () => ({ turnId: "active" }),
        resolveThread: async () => ({ id: "t", source: "codex", linkedDirectories: [{ path: root }] }),
        readThread: async ({ threadId }: { threadId: string }) => {
          if (reads.has(threadId)) await reads.get(threadId);
          return { ...thread, threadId, replay: { entries, messages: [], pagination: { hasPreviousPage: false } } };
        },
      },
      receiveAttachment: received,
    } as unknown as Host["desktop"];
    // The viewer created this thread before switching to a gateway.
    if (local === "owner") {
      mkdirSync(join(root, local));
      const name = createHash("sha256").update(JSON.stringify([thread.backend, thread.threadId])).digest("hex");
      writeFileSync(join(root, local, name), "viewer");
    }
    const engine = bindDesktopEngine(policy, carrier, {
      desktop, originRoot: join(root, local), directory: () => [], resourceCheckoutProtocol: () => undefined,
      full: () => true, capabilities: () => caps, permissions: () => permissions,
      routing: { local, next: peer => routes.get(peer), revoked: () => false,
        source: (peer, via) => routes.get(peer) === via ? caps : undefined },
      callbacks: () => ({ onEnvelope: legacy }), connected() {}, disconnected() {},
      todos: async () => [], dependencies: async () => [],
      services: () => services, pty: () => pty, output: vi.fn(),
    });
    close.push(() => engine.dispose());
    return { identity, pem, engine, writers, ack, services, threadExists, screen, desktop, carrier, routes, permissions, listeners, caps, entries, turnViewers, reads };
  }

  type Node = ReturnType<typeof node>;
  async function link(a: Node, b: Node) {
    function connect(here: Node, there: Node, remote: () => Session, dial = false) {
      here.routes.set(there.identity.id, there.identity.id);
      const trusted = trustedPeerPin(there.identity.id, there.pem, "full", here.caps, here.permissions);
      const grants = factoryGrant === undefined ? undefined : desktopGatewayGrants(trusted.scopes, 0n);
      const pin = !grants ? there.identity : dial ? { ...trusted, scopes: grants.pinScopes } : trusted;
      return new Session({
        pause() {}, resume() {}, close() {},
        write(data, done) { queueMicrotask(() => { remote().receive(data); done(); }); },
      }, {
        ...here.carrier, identity: here.identity, pins: () => [pin],
        scopes: dial && grants ? grants.requestScopes : here.carrier.scopes, receiveScopes: here.carrier.receiveScopes,
        async handle(frame, abort, session) {
          if (frame.lane === 3) methods.push(here.identity.id + ":" + frame.frameType);
          if (frame.lane === 2 && frame.frameType === 1) methods.push(String(body(frame.payload).get(1)));
          await here.carrier.handle(frame, abort, session);
        },
        ready(session) {
          if (dial) here.carrier.adaptClient!(session, { onEnvelope: legacy });
          here.carrier.ready!(session);
        },
      }, dial ? there.identity : undefined);
    }
    const server: Session = connect(b, a, () => client);
    const client: Session = connect(a, b, () => server, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    return { server, client, pin: a.identity, send: vi.spyOn(client, "sendStream") };
  }
  const viewer = node("viewer");
  const owner = node("owner");
  const gateway = routed ? node("gateway") : undefined;
  const last = await link(gateway ?? viewer, owner);
  const first = gateway ? await link(viewer, gateway) : last;
  if (gateway) {
    viewer.routes.set("owner", "gateway");
    owner.routes.set("viewer", "gateway");
  }
  const native = () => viewer.engine.client("owner");
  const openBackend = () => new DesktopRemoteBackend(native, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }), async response => response);
  resetPwf3Telemetry();
  return { backend: openBackend(), openBackend, viewer, gateway, client: native()!, root, first, last, owner, methods, received, submitTurn, renameThread, legacy };
}

it.each([false, true])("pins the command payload at dispatch across hashing and replay (gateway %s)", async routed => {
  const { backend, renameThread, legacy } = await network(routed);
  const command = {
    tag: "thread.rename" as const, target: { ...thread }, requestId: "edit", createdAtMs: BigInt(Date.now()),
    typedInput: { title: "original" },
  };
  const retry = structuredClone(command);
  const pending = backend.dispatchDesktop(command);
  command.typedInput.title = "later";
  const receipt = await pending;
  expect(receipt.outcome).toBe("completed");
  expect(await backend.dispatchDesktop(retry)).toEqual(receipt);
  expect(renameThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "original" }));
  expect(legacy).not.toHaveBeenCalled();
});

function serviceFixture() {
  let now = 0;
  const services = new DesktopThreadServices({
    instanceId: "owner", allowForwarding: () => true, threadExists: async () => true, now: () => now,
  });
  onTestFinished(() => services.dispose());
  return { services, expire: () => { now += 60001; } };
}

const declaration = { name: "docs", port: 8000, protocol: "http", ttlSeconds: 60 } as const;

it.each(["remove", "expire", "dispose"])("does not resurrect a superseded TCP declaration after %s", async action => {
  const { services, expire } = serviceFixture();
  // Both membership probes settle before either advertisement returns to
  // the desktop index. Only the second protocol can own this endpoint.
  const [, current] = await Promise.all([
    services.advertise(thread, declaration),
    services.advertise(thread, { ...declaration, protocol: "https" }),
  ]);
  expect(await services.list(thread)).toEqual([current]);
  expect([...services.threads()]).toEqual([thread]);
  if (action === "remove") services.remove(thread, current.serviceId);
  if (action === "expire") expire();
  if (action === "dispose") {
    const pending = services.advertise(thread, { ...declaration, port: 8001 });
    // Run disposal after the base commit but before desktop publication.
    await Promise.resolve();
    services.dispose();
    await pending;
  }
  expect(await services.list(thread)).toEqual([]);
  expect({ threads: [...services.threads()], present: services.hasThread(thread) }).toEqual({ threads: [], present: false });
});

it("bounds TCP membership work per lease independently of unrelated declarations", async () => {
  for (const count of [8, 16, 32]) {
    const { services } = serviceFixture();
    let probes = 0;
    const keys = Array.from({ length: count }, (_, i) => ({
      backend: thread.backend, get threadId() { probes++; return String(i); },
    }));
    for (const key of keys) await services.advertise(key, declaration);
    probes = 0;
    expect(keys.every(key => services.hasThread(key))).toBe(true);
    expect(probes).toBeLessThanOrEqual(count * 2);
  }
});

it.each([false, true])("negotiates checkout discovery using the configured gateway grant %s", async granted => {
  const { backend, first } = await network(false, false, granted);
  expect(first.client.receiveScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE).toBe(0n);
  expect(Boolean(first.client.peerReceiveScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)).toBe(granted);
  const result = backend.readDesktop({ tag: "checkout.discovery", selector: {} });
  if (granted) await expect(result).resolves.toMatchObject({ items: [{ id: "viewer0" }, { id: "viewer1" }] });
  else await expect(result).rejects.toThrow();
});

it("bounds owner inventory probes for actual TCP lease dispatches", async () => {
  const { owner, backend } = await network(false);
  owner.caps.push("service_forward_v2");
  owner.permissions.portForwarding = true;
  for (let i = 1; i <= 32; i++) {
    const { serviceId, port } = await owner.services.advertise({ ...thread, threadId: String(i) }, declaration);
    if (![8, 16, 32].includes(i)) continue;
    owner.threadExists.mockClear();
    const createdAtMs = BigInt(Date.now());
    const lease = await backend.dispatchDesktop({ tag: "tcp.lease", target: { serviceId }, requestId: "lease-" + i,
      createdAtMs, typedInput: { port, requestedExpiry: createdAtMs + 10000n } });
    expect(lease.outcome).toBe("completed");
    expect.soft(owner.threadExists.mock.calls.length, "declarations " + i).toBeLessThanOrEqual(2);
  }
});

it.each([false, true])("filters before the folder limit and preserves partial results (gateway %s)", async routed => {
  const { backend, root, owner, legacy } = await network(routed);
  const dir = join(realpathSync(root), "projects");
  mkdirSync(dir);
  const names = Array.from({ length: 101 }, (_, i) => "folder-" + String(i).padStart(3, "0"));
  for (const name of names) mkdirSync(join(dir, name));
  const projects = new RemoteProjectService({ roots: () => [dir], register: async () => {}, canManageProjects: () => true });
  owner.desktop.projects!.handle = projects.handle.bind(projects);
  const location = { root: dir, segments: [] };
  const page = await backend.remoteProject({ action: "browse", location });
  if (page.action !== "browse") throw new Error("Missing browse page");
  expect(page.truncated).toBe(true);
  expect(page.folders).toHaveLength(100);
  const missing = names.find(name => !page.folders.includes(name))!;
  await expect(backend.remoteProject({ action: "browse", location, filter: missing.toUpperCase() }))
    .resolves.toEqual({ action: "browse", folders: [missing], truncated: false });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("registers a 4096-byte owner path and returns the full key (gateway %s)", async routed => {
  const { backend, root, owner, legacy } = await network(routed);
  const segments = Array<string>(16).fill("a".repeat(239));
  segments.push("b".repeat(4096 - Buffer.byteLength(join(root, ...segments)) - 1));
  const directoryKey = "directory:" + join(root, ...segments).replaceAll("\\", "/");
  vi.spyOn(owner.desktop.projects!, "handle").mockImplementation(async (_, action) => action === "listRoots"
    ? { action, roots: [root] }
    : { action: "register", project: { directoryKey, directoryPath: join(root, ...segments), directoryLabel: segments.at(-1)! } });
  await expect(backend.remoteProject({ action: "register", location: { root, segments } }))
    .resolves.toMatchObject({ project: { directoryKey } });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("admits only enabled native file pushes and persists verified bytes (gateway %s)", async routed => {
  const { client, owner, methods, legacy } = await network(routed);
  await expect(pushFederationFile(client, bytes, "test.bin")).rejects.toThrow();
  expect(methods).not.toContain("resource.open");
  owner.permissions.filePush = true;
  const result = await pushFederationFile(client, bytes, "test.bin");
  expect(readFileSync(result.path)).toEqual(bytes);
  expect(owner.desktop.push!.onCompleted).toHaveBeenCalledExactlyOnceWith("viewer", result);
  expect(legacy).not.toHaveBeenCalled();
});

async function terminalFixture(routed = false) {
  const { viewer, owner, client, gateway, legacy, first } = await network(routed);
  if (gateway) {
    gateway.permissions.remoteShells = true;
    gateway.caps.push("remote_pty");
  }
  owner.permissions.remoteShells = true;
  owner.caps.push("remote_pty");
  const control = viewer.engine.remotePty("owner", () => ({
    open: request => owner.engine.openRaw("viewer", request, routed ? "gateway" : "viewer"),
    resize: legacy, input: legacy, close: legacy, ack: legacy,
  }));
  await control.open({ ...thread, cols: 80, rows: 24 });
  const list = () => client.read({ tag: "pty.list", selector: {} });
  const { sessionId, lease } = (await list()).items[0];
  return { owner, client, control, list, first, scope: { sessionId, lease } };
}

it.each([false, true])("credits ordered live PTY output only on its original binding (gateway %s)", async routed => {
  const { owner, control, scope, first } = await terminalFixture(routed);
  const { sessionId } = scope;
  owner.writers[0](sessionId, 2, Buffer.from("abc"));
  owner.writers[0](sessionId, 3, Buffer.from("de"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(owner.ack.mock.calls).toEqual([
    ["viewer", { sessionId, bytes: 3 }], ["viewer", { sessionId, bytes: 2 }],
  ]);
  const receive = first.server.receive.bind(first.server);
  const held: Buffer[] = [];
  const pause = vi.spyOn(first.server, "receive").mockImplementation(data => { held.push(Buffer.from(data)); });
  owner.writers[0](sessionId, 4, Buffer.from("late"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(held.length).toBeGreaterThan(0);
  // Retire before the return credit reaches the owner.
  owner.engine.terminalExited("viewer", sessionId, "owner", 0);
  pause.mockRestore();
  for (const data of held) receive(data);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(owner.ack).toHaveBeenCalledTimes(2);
  await control.ack({ sessionId, bytes: 4 });
  expect(owner.ack).toHaveBeenCalledTimes(2);
});

it("lists live terminal output and Lane 4 geometry", async () => {
  const { owner, client, control, list, scope } = await terminalFixture();
  await control.resize({ sessionId: scope.sessionId, cols: 99, rows: 40 });
  await new Promise<void>(resolve => setImmediate(resolve));
  owner.screen.seq++;
  const { session } = await client.read({ tag: "pty.snapshot", selector: { ...scope, lastOutputSeq: 0n } });
  expect(session).toMatchObject({ columns: 99, rows: 40, outputSeq: 2n });
  expect((await list()).items).toEqual([session]);
});

it("keeps terminal exit replayable after stream teardown", async () => {
  const { owner, client, list, scope } = await terminalFixture();
  const changed = vi.fn();
  const failed = vi.fn();
  const sub = client.subscribeTerminal(scope, changed, failed);
  await sub.resume();
  owner.engine.terminalExited("viewer", scope.sessionId, "owner", 7);
  await new Promise<void>(resolve => setImmediate(resolve));
  const exit = { sessionId: scope.sessionId, state: "exit", exitCode: 7 };
  expect(changed).toHaveBeenCalledExactlyOnceWith(exit);
  expect(failed).not.toHaveBeenCalled();
  expect((await list()).items).toEqual([]);
  await expect(client.read({ tag: "pty.state", selector: scope })).resolves.toMatchObject({ typedState: exit });
  sub.suspend();
  owner.permissions.remoteShells = false;
  await expect(client.read({ tag: "pty.state", selector: scope })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("uses the 1.6.x project RPC on a standalone connection", async () => {
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "legacy", sendEnvelope: vi.fn() });
  const response = { action: "listRoots", roots: ["/repo"] };
  const sent = vi.spyOn(rpc, "request").mockResolvedValue(response);
  const backend = new DesktopRemoteBackend(() => undefined, () => [], rpc);
  await expect(backend.remoteProject({ action: "listRoots" })).resolves.toEqual(response);
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ params: { action: "listRoots" } }));
});

it.each([false, true])("routes desktop project reads without a compatibility RPC (gateway %s)", async routed => {
  const { backend, root, owner, methods, legacy } = await network(routed);
  await expect(backend.remoteProject({ action: "listRoots" })).resolves.toEqual({ action: "listRoots", roots: [root] });
  await expect(backend.remoteProject({ action: "browse", location: { root, segments: [] } })).resolves.toMatchObject({
    action: "browse", folders: ["src", "test"],
  });
  expect(methods.filter(method => method === "domain.read")).toHaveLength(routed ? 4 : 2);
  await expect(backend.remoteProject({ action: "register", location: { root, segments: ["src"] } })).resolves.toEqual({
    action: "register", project: { directoryKey: "persisted", directoryLabel: "src",
      directoryPath: join(root, "src").replaceAll("\\", "/") },
  });
  owner.caps.splice(owner.caps.indexOf("remote_project_management_v1"), 1);
  await expect(backend.remoteProject({ action: "listRoots" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves typed desktop projections and lease identity (gateway %s)", async routed => {
  const { backend, root, owner, gateway, legacy } = await network(routed);
  owner.caps.push("thread_mcp_connections", "agent_notifications", "operator_requests", "pending_request_control",
    "thread_todos", "thread_research", "factory_federation_v2", "service_forward_v2", "peer_roles_v1");
  owner.permissions.portForwarding = true;
  if (gateway) {
    await expect(backend.readDesktop({ tag: "factory.projects", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    gateway.caps.push("factory_federation_v2", "service_forward_v2");
    gateway.permissions.portForwarding = true;
  }
  const path = join(root, "example.txt");
  writeFileSync(path, bytes);
  await expect(backend.readDesktop({ tag: "files.browse", selector: { thread, path: root } }))
    .resolves.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ path, length: 4n })]) });
  await expect(backend.readDesktop({ tag: "files.recent", selector: { thread } }))
    .resolves.toMatchObject({ items: [{ path, length: 4n }] });
  await expect(backend.readDesktop({ tag: "mcp.describe", selector: { thread } }))
    .resolves.toEqual({ items: [{ id: "conn", name: "Local" }] });
  await expect(backend.readDesktop({ tag: "agent.memory", selector: thread })).resolves.toMatchObject({ text: "memory" });
  await expect(backend.readDesktop({ tag: "todo.review", selector: target }))
    .resolves.toMatchObject({ items: [{ reviewId: "r", thread }] });
  await expect(backend.readDesktop({ tag: "operator.requests", selector: { thread, filter: "all" } }))
    .resolves.toMatchObject({ items: [{ requestId: "q", text: "Continue?" }] });
  await expect(backend.readDesktop({ tag: "notifications.snapshot", selector: { thread } }))
    .resolves.toMatchObject({ items: [{ requestId: "n", text: "Ready" }] });
  await expect(backend.readDesktop({ tag: "research.listMathosSwarms", selector: {} }))
    .resolves.toEqual({ items: [{ id: "s", name: "alpha" }] });
  await expect(backend.readDesktop({ tag: "factory.projects", selector: {} }))
    .resolves.toEqual({ items: [{ id: "pr", name: "Example" }] });
  await expect(backend.readDesktop({ tag: "checkout.discovery", selector: {} }))
    .resolves.toEqual({ items: [{ id: "viewer0", name: "CPU" }, { id: "viewer1", name: "CPU" }] });
  await expect(backend.readDesktop({ tag: "usage.pricing", selector: thread }))
    .resolves.toEqual({ inputTokens: 10n, outputTokens: 12n, costMicros: 14n });
  await expect(backend.readDesktop({ tag: "messaging.platforms", selector: {} }))
    .resolves.toMatchObject({ items: [{ id: "slack", status: "connected" }] });
  await expect(backend.readDesktop({ tag: "admin.load", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  const { serviceId, port } = await owner.services.advertise(thread, { name: "docs", protocol: "http", port: 8000 });
  await expect(backend.readDesktop({ tag: "tcp.services", selector: {} }))
    .resolves.toEqual({ items: [{ serviceId, name: "docs", port }] });
  const createdAtMs = BigInt(Date.now());
  const lease = await backend.dispatchDesktop({ tag: "tcp.lease", target: { serviceId }, requestId: "lease", createdAtMs,
    typedInput: { port, requestedExpiry: createdAtMs + 10000n } });
  if (lease.tag !== "tcp.lease" || !lease.result) throw new Error("Missing native lease");
  expect(owner.services.ownsLease("viewer", lease.result.lease, serviceId, port)).toBe(true);
  await expect(backend.desktopReceipt({ tag: "tcp.lease", target: { serviceId }, owner: "owner", requestId: "lease" }))
    .resolves.toEqual(lease);
  await expect(backend.dispatchDesktop({ tag: "tcp.release", target: { serviceId }, requestId: "release", createdAtMs,
    typedInput: lease.result })).resolves.toMatchObject({ outcome: "completed" });
  expect(owner.services.ownsLease("viewer", lease.result.lease, serviceId, port)).toBe(false);
  owner.permissions.filePull = false;
  await expect(backend.readDesktop({ tag: "files.recent", selector: { thread } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(legacy).not.toHaveBeenCalled();
  const { emissions, innerMethods } = snapshotPwf3Telemetry();
  expect(innerMethods).toEqual({});
  for (const method of ["federation.envelope", "backend.readThread", "blob_chunk"]) expect(emissions[method]).toBeUndefined();
});

it.each([false, true])("replays changes from production atomic owner reads (gateway %s)", async routed => {
  const { owner, gateway, client, legacy } = await network(routed);
  owner.caps.push("agent_notifications", "operator_requests", "pending_request_control", "factory_federation_v2");
  gateway?.caps.push("factory_federation_v2");
  const { publisher } = owner.engine;
  const changes = vi.fn();
  const failed = vi.fn();
  const install = vi.fn();
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({ threads: [] } as never);
  onTestFinished(() => inventory.mockRestore());
  const interests = [{ topic: "operator" }, { topic: "notifications" },
    { topic: "factory", projectKey: "pr" }, { topic: "checkout", resourceId: "viewer0" }] as const;
  const race = vi.spyOn(owner.desktop, "notices");
  const original = owner.desktop.notices;
  race.mockImplementationOnce(async (...args) => {
    publisher.notificationsChanged(undefined, thread);
    return original(...args);
  });
  await expect(client.read({ tag: "notifications.state", selector: { owner: "owner" } }))
    .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  const subscriptions = interests.map(interest =>
    client.subscribeChanges(interest, install, changes, failed));
  await Promise.all(subscriptions.map(sub => sub.resume()));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  expect(install).toHaveBeenCalledTimes(4);
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ requestId: "q" })] }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ requestId: "n" })] }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ resource: { id: "viewer0", name: "CPU" } }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ step: "review" })] }));
  publisher.operatorChanged(undefined, "seen", thread);
  publisher.notificationsChanged(undefined, thread);
  publisher.factoryChanged(undefined, "other", "policies");
  publisher.factoryChanged(undefined, "pr", "items");
  publisher.checkoutRevision();
  await flush();
  expect(changes.mock.calls.map(([event]) => event.kind).sort()).toEqual(["items", "seen", "status", "updated"]);
  expect(failed).not.toHaveBeenCalled();
  owner.caps.splice(owner.caps.indexOf("agent_notifications"), 1);
  publisher.notificationsChanged(undefined, thread);
  await flush();
  expect(changes).toHaveBeenCalledTimes(4);
  for (const sub of subscriptions) sub.suspend();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps reads, receipts and binary transfers native (gateway %s)", async routed => {
  const { client, backend, root, owner, first, last, methods, received, submitTurn, renameThread, legacy } = await network(routed);
  expect(await backend.resolveActiveTurn(thread)).toEqual({ ...thread, turnId: "active" });
  const lookup = { tag: "thread.rename", target: thread, owner: "owner", requestId: "same" } as const;
  const command = { ...lookup, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { title: "renamed" } };
  const { result, writes } = await measureSqliteWrites(() => client.command(command));
  expect(result.outcome).toBe("completed");
  expect(writes.commits).toBe(3);
  const duplicate = await measureSqliteWrites(async () => {
    expect(await client.command(command)).toEqual(result);
    expect(await client.domain.receipt(lookup, 5000, signal)).toEqual({ ok: true, value: result });
  });
  expect(duplicate.writes.commits).toBe(0);
  expect(renameThread).toHaveBeenCalledOnce();
  expect((await backend.readThread(thread)).replay.messages[0]?.text).toBe("needle");
  expect(await backend.readTurnAssistantReply({ ...thread, turnId: "old", text: "needle" })).toMatchObject({ message: { id: "msg" } });
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  const update = { turnId: "live", items: [{ itemId: "i", content: "delta", origin: "message", role: "assistant" as const, offset: 0 }] };
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id: "live" } },
  } });
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "item/agentMessage/delta", params: { threadId: thread.threadId, turnId: "live", itemId: "i", delta: "delta" },
  } });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledWith(update);
  expect(methods).toContain("viewer:1");
  subscription.suspend();
  const hits = vi.fn();
  expect(await client.history.callStream({ scope: target, query: "needle", limit: 1 }, 5000, signal, hits))
    .toMatchObject({ ok: true, value: { count: 1 } });
  expect(hits).toHaveBeenCalledWith(expect.objectContaining({ thread, itemId: "msg" }));

  const file = join(root, "file.txt");
  writeFileSync(file, bytes);
  expect(Buffer.from((await client.transfers.download({ purpose: "filePull", target, selector: { path: file } })).bytes)).toEqual(bytes);
  const destination = { platform: "original", channelId: "r", bindingId: "a" };
  await expect(client.sendAttachment(destination, bytes, "application/octet-stream", signal)).rejects.toThrow();
  await expect(client.transfers.upload({ purpose: "filePush", target, name: "x", mediaType: "text/plain" }, bytes)).rejects.toThrow();
  const turn = await backend.startTurn({
    ...thread, queueEntryId: "submit", input: [
      { type: "text", text: "review" },
      { type: "localFile", name: "turn.txt", path: file, mimeType: "text/plain", sizeBytes: bytes.length },
      { type: "localFile", name: "inbox.txt", path: file, mimeType: THREAD_FILE_MIME, sizeBytes: bytes.length },
    ],
  });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "next" })).toEqual(["viewer"]);
  expect(turn).toMatchObject({ queueStatus: "started", turnId: "next" });
  const progress = vi.fn();
  const commandFeed = client.subscribeCommand({ ...lookup, tag: "turn.start", requestId: "submit" }, progress, failed);
  await commandFeed.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(commandFeed.current?.state).toMatchObject({ state: "dispatched" });
  for (const listener of owner.listeners) {
    await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
      threadId: thread.threadId, origin: "manual", queueEntryId: turn.queueEntryId!, status: "terminal",
      turnId: "next", terminalStatus: "turn/completed",
    } } });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
  commandFeed.suspend();
  expect(submitTurn).toHaveBeenCalledOnce();
  const [prompt, attachment] = submitTurn.mock.calls[0]![0].input;
  expect(readFileSync(JSON.parse(prompt!.text.split("\n").at(-1)!).path)).toEqual(bytes);
  expect(Buffer.from(attachment!.data, "base64")).toEqual(bytes);
  owner.permissions.filePush = true;
  await client.sendAttachment(destination, bytes, "application/octet-stream", signal);
  expect(received).toHaveBeenCalledWith("viewer", destination, bytes);
  expect(first.send).toHaveBeenCalled();
  expect(last.send).toHaveBeenCalled();
  expect(methods).toEqual(expect.arrayContaining(["domain.read", "command.dispatch", "command.receipt",
    "thread.history", "search.content", "resource.prepare", "resource.open", "resource.commit"]));
  expect(legacy).not.toHaveBeenCalled();
  const telemetry = snapshotPwf3Telemetry();
  expect(telemetry.innerMethods).toEqual({});
  expect(telemetry.sentBytes.lane5).toBeGreaterThan(bytes.length);
  expect(telemetry.receivedBytes.lane5).toBeGreaterThan(bytes.length);
  expect(telemetry.emissions["federation.envelope"]).toBeUndefined();
  expect(telemetry.emissions["backend.readThread"]).toBeUndefined();
  expect(telemetry.emissions.blob_chunk).toBeUndefined();

  const narrow = last.server.receiveScopes & ~(Pwf3GrantScope.SCOPE_BLOB_READ | Pwf3GrantScope.SCOPE_BLOB_WRITE
    | Pwf3GrantScope.SCOPE_THREAD_MANAGE | Pwf3GrantScope.SCOPE_THREAD_OPERATE);
  last.pin.scopes = narrow;
  last.server.refresh();
  await expect(backend.renameThread({ ...thread, name: "denied" })).rejects.toThrow();
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
  await expect(client.transfers.threadFile(thread, "lost", bytes)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(client.transfers.download({ purpose: "filePull", target, selector: { path: file } })).rejects.toThrow();
});

// Each window can ask the runtime for a new backend. Count physical requests
// at every hop, including the return to idle between bursts.
it.each([false, true])("shares concurrent hydration only within a route and window (gateway %s)", async routed => {
  const { openBackend, methods, legacy } = await network(routed);
  const count = () => methods.filter(method => method === "thread.history").length;
  const hops = routed ? 2 : 1;
  const costs: number[] = [];
  for (const size of [2, 4, 8]) {
    const start = count();
    const responses = await Promise.all(Array.from({ length: size }, () => openBackend().readThread(thread)));
    expect(responses.map(r => r.replay.lastAssistantMessage)).toEqual(Array(size).fill("needle"));
    costs.push(count() - start);
  }
  const start = count();
  await Promise.all([1, 2, 1].map(limit => openBackend().readThread({ ...thread, limit })));
  expect(legacy).not.toHaveBeenCalled();
  expect({ costs, mixed: count() - start }).toEqual({ costs: [hops, hops, hops], mixed: 2 * hops });
});

// Exercise both delivery schedules with the same SQLite transitions. The
// observer must see each committed state once, in order, even if the owner
// finishes before the transport gets another turn of the event loop.
it.each([false, true])("publishes each queued receipt transition once (yield between events %s)", async drain => {
  const { backend, client, owner, submitTurn } = await network(true, true);
  const admission = await backend.startTurn({ ...thread, queueEntryId: "queued", input: [{ type: "text", text: "hold" }] });
  expect(admission.queueStatus).toBe("queued");
  const observed: string[] = [];
  const failed = vi.fn();
  const subscription = client.subscribeCommand({ tag: "turn.start", owner: "owner", target: thread, requestId: "queued" },
    receipt => observed.push(receipt.state), failed);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await subscription.resume();
  await flush();
  expect(subscription.current?.state.state).toBe("accepted");
  const expected: string[] = [];
  const pending = [];
  for (const status of ["started", "started", "terminal", "terminal"] as const) {
    const state = status === "started" ? "dispatched" : "completed";
    if (!expected.includes(state)) expected.push(state);
    for (const listener of owner.listeners) {
      pending.push(listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: thread.threadId, origin: "manual", queueEntryId: admission.queueEntryId!, status, turnId: "queued-turn",
        ...(status === "terminal" && { terminalStatus: "turn/completed" }),
      } } }));
    }
    if (drain) {
      await flush();
      expect(observed).toEqual(expected);
    }
  }
  await Promise.all(pending);
  expect(owner.turnViewers.viewers({ ...thread, turnId: "queued-turn" })).toEqual(["viewer"]);
  await flush();
  subscription.suspend();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(observed).toEqual(expected);
  expect(failed).not.toHaveBeenCalled();
});

it("starts a fresh feed after visibility loss detached its producer on the same session", async () => {
  const { owner, client } = await network(true);
  const snapshot = async () => {
    const result = await client.history.read({ thread, limit: 1 }, 5000, signal);
    if (!result.ok) throw new Error("history failed " + result.error.code);
    return result.value.snapshot;
  };
  const initial = await snapshot();
  expect(await snapshot()).toEqual(initial);
  const event = (id: string) => owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id } },
  } });
  owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  event("hidden");
  owner.caps.push("thread_detail");
  const restored = await snapshot();
  expect(restored.epoch).not.toBe(initial.epoch);
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  event("visible");
  await new Promise<void>(resolve => setImmediate(resolve));
  subscription.suspend();
  expect(failed).not.toHaveBeenCalled();
  expect(changed.mock.calls.map(([turn]) => turn.turnId)).toEqual(["visible"]);
});

it("does not join a retiring read after the same gateway route is restored", async () => {
  const { backend, viewer, legacy } = await network(true);
  // The in-memory carrier delivers on the next microtask. Withdraw and
  // restore the route while the first call is still waiting for that turn.
  const old = backend.readThread(thread);
  viewer.routes.delete("owner");
  viewer.engine.refreshNative();
  viewer.routes.set("owner", "gateway");
  viewer.engine.refreshNative();
  const [retired, fresh] = await Promise.allSettled([old, backend.readThread(thread)]);
  expect(retired.status).toBe("rejected");
  expect(fresh).toMatchObject({ status: "fulfilled", value: { replay: { lastAssistantMessage: "needle" } } });
  expect(legacy).not.toHaveBeenCalled();
});

// A shape outside the native schema must reach the full owner operation
// unchanged. Never turn an error from native dispatch into a second write.
it.each([
  ["readThread", { ...thread, display: { kind: "pricing" } }],
  ["readThread", { ...thread, includeEvaluation: true, includeAccounting: true }],
] as const)("preserves owner semantics for %s %j", async (method, request) => {
  const { backend, methods } = await network(true);
  const marker = new Error("owner response");
  const operation = vi.spyOn(FederationRemoteBackendClient.prototype, method).mockRejectedValue(marker);
  onTestFinished(() => operation.mockRestore());
  await expect(backend[method](request as never)).rejects.toBe(marker);
  expect(operation).toHaveBeenCalledWith(request);
  expect(methods).not.toContain("command.dispatch");
});

it.each([false, true])("preserves composer settings, attribution and mount opt-out (gateway %s)", async routed => {
  const { backend, owner, submitTurn, legacy } = await network(routed);
  const settings = { fastMode: false, executionMode: "auto", model: "x", reasoningEffort: "high",
    delivery: "new_turn", acpRuntime: { configValues: { project: "x" }, currentModeId: "mode", updatedAt: 10 } } as const;
  await backend.startTurn({ ...thread, input: [{ type: "text", text: "review" }], ...settings,
    messageOrigin: { kind: "agent", sourceThread: { ...thread, instanceId: "spoof" } }, mountCreatedThreads: false });
  expect(submitTurn.mock.calls[0][0]).toMatchObject({ ...settings, messageOrigin: {
    kind: "agent", sourceThread: { ...thread, instanceId: "viewer" },
  } });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "next" })).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("returns owner placement and checkout results without a second read (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  await expect(backend.setThreadPin({ ...thread, pinned: true })).resolves.toEqual({ ...thread, pinnedRank: "rank" });
  await expect(backend.setThreadReaction({ ...thread, emoji: "👍", present: true }))
    .resolves.toEqual({ ...thread, reactions: ["👍"] });
  await expect(backend.setThreadCheckoutHibernation({ ...thread, keepAwake: true, restore: true }))
    .resolves.toEqual({ ...thread, keepAwake: true, hibernated: false });
  expect(owner.desktop.registry.setThreadCheckoutHibernation).toHaveBeenCalledWith({ ...thread, keepAwake: true, restore: true });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("stamps the requesting viewer on thread creation and fork (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const createdAtMs = BigInt(Date.now());
  await expect(backend.dispatchDesktop({ tag: "thread.create", target: { owner: "owner" },
    requestId: "create", createdAtMs, typedInput: { backend: "codex" } })).resolves.toMatchObject({ outcome: "completed" });
  await expect(backend.dispatchDesktop({ tag: "thread.fork", target: thread,
    requestId: "fork", createdAtMs, typedInput: { turnId: "old" } })).resolves.toMatchObject({ outcome: "completed" });
  expect(owner.engine.origins.get("codex", "created")).toBe("viewer");
  expect(owner.engine.origins.get("codex", "fork")).toBe("viewer");
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps conditional rename and inherited Token Miser native (gateway %s)", async routed => {
  const { backend, owner, renameThread, legacy } = await network(routed);
  const rename = { ...thread, name: "previous", expectedName: "current" };
  await backend.renameThread(rename);
  expect(renameThread).toHaveBeenCalledWith(rename);
  await expect(backend.setThreadTokenMiser({ ...thread, enabled: null })).resolves.toEqual(thread);
  expect(owner.desktop.registry.setThreadTokenMiser).toHaveBeenCalledWith({ ...thread, enabled: null });
  expect(legacy).not.toHaveBeenCalled();
});

it("never projects reasoning as an assistant reply", async () => {
  const { owner, backend } = await network(false);
  owner.entries.push({ id: "r", type: "reasoning", summary: ["private"], turn: { id: "old" } });
  const full = vi.spyOn(FederationRemoteBackendClient.prototype, "readThread")
    .mockResolvedValue({ ...thread, replay: { entries: owner.entries, lastAssistantMessage: "needle" } } as never);
  onTestFinished(() => full.mockRestore());
  const replay = (await backend.readThread(thread)).replay;
  expect(replay.lastAssistantMessage).toBe("needle");
  expect(replay.entries?.at(-1)?.type).toBe("reasoning");
});

it("keeps pending captures and a followed thread across idle producer eviction", async () => {
  const { owner, client, backend } = await network(true);
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  const held = Promise.withResolvers<void>();
  owner.reads.set("slow", held.promise);
  const pending = backend.readThread({ ...thread, threadId: "slow" });
  await flush();
  try {
    for (let i = 0; i < 5; i++) await backend.readThread({ ...thread, threadId: String(i) });
  } finally {
    held.resolve();
  }
  await expect(pending).resolves.toMatchObject({ threadId: "slow" });
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id: "after" } },
  } });
  await flush();
  subscription.suspend();
  expect(failed).not.toHaveBeenCalled();
  expect(changed.mock.calls.map(([turn]) => turn.turnId)).toEqual(["after"]);
});

it("validates all turn files before reserving owner resources", async () => {
  const { root, backend, methods } = await network(false);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  for (const files of [Array(9).fill(file), [file, { ...file, path: join(root, "missing") }]]) {
    await expect(backend.startTurn({ ...thread, input: files })).rejects.toThrow();
    expect(methods).not.toContain("resource.prepare");
  }
});

it("retries by attachment content across windows and rejects changed bytes", async () => {
  const { root, openBackend, methods, submitTurn } = await network(true);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const request = { ...thread, queueEntryId: "stable", input: [
    { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length },
  ] };
  const [first, concurrent] = await Promise.all([openBackend().startTurn(request), openBackend().startTurn(request)]);
  expect(concurrent).toEqual(first);
  expect(methods.filter(m => m === "resource.prepare")).toHaveLength(2); // one per hop
  methods.length = 0;
  await expect(openBackend().startTurn(request)).resolves.toEqual(first);
  writeFileSync(path, Buffer.alloc(bytes.length));
  await expect(openBackend().startTurn(request)).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(methods).not.toContain("resource.prepare");
});

it("uses the owner's project-only preview resolver and enforces 2 MiB before streaming", async () => {
  const { root, client, methods } = await network(false);
  const path = join(root, "file.md");
  writeFileSync(path, "project only");
  const request = { path, thread: { ...thread, threadId: "archived" } };
  await expect(pullDesktopMarkdown(client.transfers, request)).resolves.toMatchObject({ content: "project only" });
  methods.length = 0;
  writeFileSync(path, Buffer.alloc(2097153));
  await expect(pullDesktopMarkdown(client.transfers, { ...request, thread })).rejects.toThrow();
  expect(methods).not.toContain("resource.open");
});

it("aborts the whole batch when the second Lane 5 upload fails", async () => {
  const { root, backend, client, methods } = await network(false);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  const upload = client.resources.upload.bind(client.resources);
  const fault = vi.spyOn(client.resources, "upload").mockImplementationOnce(upload).mockRejectedValueOnce(new Error("disconnect"));
  await expect(backend.startTurn({ ...thread, input: [file, file] })).rejects.toThrow("disconnect");
  fault.mockRestore();
  expect(methods.filter(m => m === "resource.abort")).toHaveLength(2);
  expect(methods).not.toContain("resource.commit");
  await expect(backend.startTurn({ ...thread, input: Array(8).fill(file) })).resolves.toMatchObject({ turnId: "next" });
});

it.each([false, true])("releases a partially committed batch and recovers a lost commit reply (gateway %s)", async routed => {
  const { root, backend, client, submitTurn } = await network(routed);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  const commit = client.resources.commit.bind(client.resources);
  const fault = vi.spyOn(client.resources, "commit").mockImplementationOnce(commit)
    .mockRejectedValueOnce(new Error("commit failed"));
  await expect(backend.startTurn({ ...thread, input: [file, file] })).rejects.toThrow("commit failed");
  expect(submitTurn).not.toHaveBeenCalled();
  fault.mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error("reply lost");
  });
  // All eight per-caller reservations must be available immediately.
  await expect(backend.startTurn({ ...thread, input: Array(8).fill(file) })).resolves.toMatchObject({ turnId: "next" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(fault).toHaveBeenCalledTimes(10);
});

it.each([false, true])("filters project candidates before counting distinct threads (gateway %s)", async routed => {
  const { backend, owner, legacy } = await network(routed);
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({
    threads: [{ source: "claude", id: "other", projectKey: "p" },
      ...["first", "second"].map(id => ({ source: "codex", id, projectKey: "p" }))],
  } as never);
  onTestFinished(() => inventory.mockRestore());
  owner.entries.push({ id: "again", type: "message", role: "user", text: "needle", turn: { id: "old" } });
  const result = await backend.searchThreadContent({
    searchId: "two", request: { query: "needle", filters: { projectKeys: ["p"], backend: "codex" }, limit: 2 },
  });
  expect(result.results.map(row => row.threadId)).toEqual(["first", "second"]);
  expect(legacy).not.toHaveBeenCalled();
});

it("recovers both steer digests and mounts children on the authenticated sender", async () => {
  const { backend, owner, openBackend } = await network(true);
  const clientRequest = { id: "61d449db-b067-4e51-a408-a5a9763767db", createdAt: Date.now(), version: 1 as const, payloadHash: "" };
  const request = { ...thread, expectedTurnId: "active", input: [{ type: "text" as const, text: "hello" }] };
  const submission = { clientRequest, request };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableSteerRequest("owner", submission)).digest("hex");
  const initial = await backend.submitSteerRequest(submission);
  expect(initial.payloadHash).toBe(clientRequest.payloadHash);
  expect(initial.nativePayloadHash).toMatch(/^[0-9a-f]{64}$/);
  await expect(openBackend().getSteerRequest({ ...thread, id: clientRequest.id })).resolves.toMatchObject({
    payloadHash: clientRequest.payloadHash, nativePayloadHash: initial.nativePayloadHash,
  });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "active" })).toEqual(["viewer"]);
});

it.each([false, true])("admits isolated Factory work once at the owner and recovers its receipt (gateway %s)", async routed => {
  const environment = await network(routed, false, true);
  const { backend, submitTurn, legacy, openBackend } = environment;
  const clientRequest = { id: "61d449db-b067-4e51-a408-a5a9763767db", createdAt: Date.now(), version: 1 as const, payloadHash: "" };
  const request = {
    ...thread, input: [{ type: "text" as const, text: "build" }], delivery: "new_turn" as const,
    boundedStart: { before: clientRequest.createdAt + 60000, worktreePath: "/project", repository: "org/repo" },
    factoryBuilderIsolation: "local-only-v1" as const, executionMode: "auto" as const,
    approvalPolicy: "never" as const, sandbox: "workspace-write",
  };
  const submission = { request, clientRequest, callerScope: "factory-admission-v1" };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", submission)).digest("hex");
  const initial = await backend.submitTurnRequest(submission);
  expect(initial.result?.turnId).toBe("next");
  await openBackend().submitTurnRequest(submission);
  expect(submitTurn).toHaveBeenCalledTimes(1);
  expect(submitTurn.mock.calls[0][0]).toMatchObject({ ...request, origin: "manual" });
  await expect(openBackend().getTurnRequest({ ...thread, id: clientRequest.id, callerScope: "factory-admission-v1" }))
    .resolves.toMatchObject({ payloadHash: clientRequest.payloadHash, nativePayloadHash: initial.nativePayloadHash });
  const key = { ...thread, id: clientRequest.id, callerScope: "factory-admission-v1" };
  const { owner } = environment;
  const index = owner.caps.indexOf("factory_federation_v2");
  owner.caps.splice(index, 1);
  await expect(openBackend().getTurnRequest(key)).rejects.toThrow();
  owner.caps.push("factory_federation_v2");
  request.sandbox = "danger-full-access";
  clientRequest.id = "61d449db-b067-4e51-a408-a5a9763767dc";
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", submission)).digest("hex");
  await expect(backend.submitTurnRequest(submission)).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("routes desktop create and fork through native receipts (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const acpRuntime = { currentModelId: "model", configValues: { mode: "custom" } };
  await expect(backend.startThread({ backend: "codex", executionMode: "auto", acpRuntime }))
    .resolves.toEqual({ backend: "codex", threadId: "created", executionMode: "default" });
  expect(owner.desktop.registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ acpRuntime, executionMode: "auto" }));
  await expect(backend.forkThread({ backend: "codex", sourceThreadId: "created", lastTurnId: "old" }))
    .resolves.toEqual({ backend: "codex", sourceThreadId: "created", threadId: "fork", executionMode: "default", workMode: "local" });
  expect(owner.desktop.registry.forkThread).toHaveBeenCalledWith(expect.objectContaining({ sourceThreadId: "created", lastTurnId: "old" }));
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("binds native handoff import to the verified sender and stamps its result (gateway %s)", async routed => {
  const { owner, gateway, client, legacy } = await network(routed);
  for (const node of [owner, gateway]) node?.caps.push("thread_handoff", "environment_actions");
  const handoffId = "61d449db-b067-4e51-a408-a5a9763767db";
  const imported = {
    handoffId, sourceThreadId: "t", instanceId: "owner", backend: "codex", threadId: "copy",
    directoryPath: "/new", sourceArchived: false, warnings: [],
  };
  const receive = vi.fn(async () => imported);
  const prepare = vi.fn(async () => ({ version: 2, platform: "linux" }));
  Object.assign(owner.desktop, { handoff: () => ({ receive, prepare }) });
  const target = { owner: client.peer };
  const base = { ...target, target, requestId: handoffId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
  const preflight = { ...base, tag: "handoff.prepare", typedInput: {} } as const;
  await expect(client.command(preflight)).rejects.toThrow();
  expect(prepare).not.toHaveBeenCalled();
  owner.permissions.filePush = true;
  await expect(client.command(preflight)).resolves.toMatchObject({ result: { version: 2, platform: "linux" } });
  const file = await pushFederationFile(client, bytes, "test.pwragent-handoff");
  const command = { ...base, requestId: "import", tag: "handoff.import", typedInput: { handoffId, file } } as const;
  await expect(client.command(command)).resolves.toMatchObject({ result: imported });
  await expect(client.command(command)).resolves.toMatchObject({ result: imported });
  expect(receive).toHaveBeenCalledExactlyOnceWith("viewer", { handoffId, file });
  expect(owner.engine.origins.get("codex", "copy")).toBe("viewer");
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("recovers one owner-held follow-up for a stale steer (gateway %s)", async routed => {
  const { backend, owner, gateway, legacy, openBackend } = await network(routed);
  const fallback = { displayText: "retry", turn: { input: [{ type: "text" as const, text: "next" }], model: "m" } };
  const request = { ...thread, expectedTurnId: "stale", requestId: "fallback", fallback, input: [{ type: "text" as const, text: "now" }] };
  const action = {
    ...thread, ...fallback, id: "held", status: "held", manualReleaseRequired: true, kind: "turn", origin: "desktop",
    createdAt: 20, updatedAt: 20, scheduledFor: 20,
  };
  const steer = vi.fn(async () => ({ ...thread, turnId: "stale", disposition: "held", scheduledAction: action, holdReason: "stale" }));
  Object.assign(owner.desktop.backend, { steerTurn: steer });
  await expect(backend.steerTurn(request)).rejects.toThrow();
  expect(steer).not.toHaveBeenCalled();
  for (const node of [owner, gateway]) node?.caps.push("scheduled_actions");
  for (const viewer of [backend, openBackend()]) {
    await expect(viewer.steerTurn(request)).resolves.toMatchObject({ disposition: "held", holdReason: "stale", scheduledAction: action });
  }
  expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fallback, expectedTurnId: "stale" }), "federation");
  expect(owner.turnViewers.viewers({ ...thread, turnId: "stale" })).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("replaces the sender's queued input with a verified file (gateway %s)", async routed => {
  const { owner, backend, legacy, root } = await network(routed);
  const file = join(root, "replacement.txt");
  writeFileSync(file, "replacement body");
  const response = { ...thread, queueStatus: "queued", queueEntryId: "new", turnId: "new", position: 3 };
  const replace = vi.fn(async (_input: { input: { text: string }[] }) => response);
  Object.assign(owner.desktop.backend, { replaceQueuedMessage: replace });
  await expect(backend.replaceQueuedMessage({
    ...thread, queueEntryId: "old", messageOrigin: { kind: "agent", sourceThread: { ...thread, instanceId: "spoof" } },
    input: [{ type: "text", text: "change" }, { type: "localFile", path: file, mimeType: THREAD_FILE_MIME, name: "replacement.txt" }],
  })).resolves.toEqual(response);
  expect(replace.mock.calls[0][0]).toMatchObject({ queueEntryId: "old", messageOrigin: {
    kind: "agent", sourceThread: { ...thread, instanceId: "viewer" },
  } });
  const received = JSON.parse(replace.mock.calls[0][0].input[0].text.split("\n").at(-1)!);
  expect(readFileSync(received.path, "utf8")).toBe("replacement body");
  expect(legacy).not.toHaveBeenCalled();
});
