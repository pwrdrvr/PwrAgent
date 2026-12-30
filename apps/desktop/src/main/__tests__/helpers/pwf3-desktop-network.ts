import { historyTraffic } from "./pwf3-history-cost";
import { bindOwnerTurnInbox } from "../../federation/owner-turn-inbox";
import { SqliteDurableTurnRequestStore } from "../../storage/durable-turn-request-store";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import { federationEnvelopeCodec as codec } from "@pwragent/federation/federation-transport";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { registerFederationBackendHandlers, additionalFederationBackendCapabilities, FederationRemoteBackendClient } from "../../federation/federation-backend-bridge";
import { ownerCapabilities } from "../../app-server/owner-capabilities";
import { replayTail, type TailRequest } from "@pwragent/owner-core/history-tail";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { bindDesktopEngine, desktopGatewayGrants, DesktopRemoteBackend, DesktopThreadServices } from "../../federation/pwf3-desktop-engine";
import { FederationFilePullReader } from "../../federation/federation-file-pull";
import { TurnInputViewers } from "../../federation/turn-input-viewers";
import { ProductionPolicy, trustedPeerPin } from "../../federation/pwf3-production-policy";
import { resetPwf3Telemetry } from "../../federation/pwf3-telemetry";

type Host = Parameters<typeof bindDesktopEngine>[2];
const thread = { backend: "codex", threadId: "t" } as const;
export async function network(routed: boolean, queued = false, factoryGrant?: boolean,
  observe?: (receiver: string, sender: string, frame: Pwf3Frame) => void, ownerThreadsVersion?: number, peerAdmin = false, gitWrite = false,
  published?: { side: "viewer" | "gateway"; threads: number } | { side: "viewer" | "owner"; connect: 1 | 3 } | { side: "viewer" | "gateway" | "backup"; tcp: number } | { side: "owner"; git: 1 },
  servers?: Pick<import("../../federation/thread-servers").ThreadServers, "list" | "stop">, ownerTcpVersion?: number,
  readOnlyScopes?: bigint, ownerFeatureMask?: bigint) {
  const root = mkdtempSync(join(tmpdir(), "pwf3-engine-"));
  const db = StateDb.open(join(root, "db"));
  attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const methods: string[] = [];
  const received = vi.fn(async () => true);
  const submitTurn = vi.fn(async (request: { input: { text: string; data: string }[]; queueEntryId?: string }) => {
    const entry = { ...thread, id: request.queueEntryId };
    return queued ? { status: "queued", entry } : { status: "started", turnId: "next", entry };
  });
  const renameThread = vi.fn();
  const legacy = vi.fn((_request?: unknown) => { throw new Error("Unexpected legacy traffic"); });
  const close: (() => void)[] = [];
  onTestFinished(() => {
    for (const dispose of close) dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  let routedTcpVersion: () => number | undefined = () => undefined;
  let routedGitVersion: () => number | undefined = () => undefined;
  let routedHistory: NonNullable<Host["routedHistory"]> = () => undefined;
  let bindingSequence = 0;
  function node(local: string) {
    const policy = new ProductionPolicy();
    const carrier = policy.build({
      readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    } as Parameters<typeof policy.build>[0], local, root, [], pin => pin)!;
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
    const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
    const identity = { id: local, scopes: readOnlyScopes ?? (peerAdmin ? 8191n : 4095n), key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
    const caps: FederationCapability[] = [
      "durable_turn_requests_v1", "gateway_relay", "remote_window", "thread_navigation", "thread_detail", "turn_control", "environment_actions", "remote_project_management_v1",
      "federated_search", "turn_input_blobs", "messaging_route", "messaging_files", "file_pull", "file_push", "pwrsnap_connection",
      ...(peerAdmin ? [
        "peer_roles_v1" as const,
        "outpost_host_policy_v1" as const,
        "outpost_model_sync_v1" as const,
        "outpost_self_update_v1" as const,
      ] : []),
    ];
    if (gitWrite) caps.push("thread_git_actions_v1");
    if (factoryGrant !== undefined && (local === "owner" || factoryGrant)) caps.push("factory_federation_v2");
    const permissions = { filePull: true, filePullOutsideThreadDirectories: false, filePush: false, portForwarding: false, remoteShells: false };
    const threadExists = vi.fn(async () => true);
    const allowForwarding = vi.fn(() => permissions.portForwarding);
    const threadNamesPort = vi.fn(async () => true);
    let reap: (() => Promise<void>) | undefined;
    const services = new DesktopThreadServices({
      instanceId: local, allowForwarding, threadExists,
      threadNamesPort, servers: local === "owner" ? servers : undefined,
      // Drive inventory maintenance explicitly so it cannot consume a dispatch's probes.
      scheduleReap(tick) {
        reap = tick;
        return () => { reap = undefined; };
      },
    });
    close.push(() => services.dispose());
    const routes = new Map<string, string>();
    const sourceCapabilities = new Map<string, FederationCapability[]>();
    type Listener = Parameters<Host["desktop"]["registry"]["onEvent"]>[0];
    const listeners = new Set<Listener>();
    const turnViewers = new TurnInputViewers();
    const reads = new Map<string, Promise<void>>();
    const entries: unknown[] = [{ id: "msg", type: "message", text: "needle", role: "assistant", turn: { id: "old" } }];
    const preview = new FederationFilePullReader({
      permissions: () => permissions,
      resolveThread: async () => ({ linkedDirectories: [], projectKey: root } as never),
    });
    const screen = { cols: 80, rows: 24, seq: 1, data: "hello", timestamp: 1234, truncated: false, pendingEscape: "\x1b[" };
    const writers: ((id: string, seq: number, data: Buffer) => void)[] = [];
    const ack = vi.fn();
    const terminal = async (_peer: string, _request: unknown, writer?: typeof writers[number]) => {
      if (writer) writers.push(writer);
      return { sessionId: "term", cwd: root, shell: "sh", status: "running", snapshot: { ...screen } };
    };
    const pty = {
      ack, open: terminal, snapshot: vi.fn(terminal), rename: vi.fn(), describe: vi.fn(() => ({ sessionId: "term", cwd: root, shell: "sh", status: "running", snapshot: { ...screen } })), detachRawOutput() {},
      list: async () => [{ sessionId: "term", threadKey: "codex:t", cwd: root, shell: "sh", status: "running",
        panelHidden: false, createdAt: 1234 }],
      resize(_viewer: string, { cols, rows }: { cols: number; rows: number }) { Object.assign(screen, { cols, rows }); },
    } as unknown as ReturnType<Host["pty"]>;
    const desktop = {
      turnViewers, preview,
      backend: {
        getNavigationLaunchpadConfig: vi.fn(async () => ({ protocol: 2 as const, revision: "empty" })),
        readFactoryPeerLocalItems: async () => ({ items: [{ projectKey: "pr", key: "thread:codex:t", lastActivityAt: 5,
          plan: [{ step: { id: "review" }, status: "current" }] }] }),
        readFactoryPeerPolicies: async () => ({ policies: [{ ownerProjectKey: "pr", effectiveMode: "observe" }] }),
        setThreadReaction: vi.fn(async () => ({ ...thread, reactions: ["👍"] })),
        setThreadPin: vi.fn(async () => ({ ...thread, pinnedRank: "rank" })),
        listMcpConnections: async () => ({ connections: [] }),
        listRecentFileReferences: async () => ({ files: [{ path: join(root, "example.txt") }] }),
      },
      overlay: {
        readThreadToolAccounting: async () => ({ summaries: [], alerts: [], invocations: [] }),
        readThreadPricing: async () => ({ summaries: [], lines: [
          { inputTokens: 3, outputTokens: 4, totalCostMicros: 5 }, { inputTokens: 7, outputTokens: 8, totalCostMicros: 9 },
        ].map((line, i) => ({
          ...thread, ...line, totalTokens: line.inputTokens + line.outputTokens, cachedInputTokens: 0, cachedInputCostMicros: 0,
          uncachedInputTokens: line.inputTokens, uncachedInputCostMicros: 0, outputCostMicros: line.totalCostMicros,
          usageLineId: "line-" + i, createdAt: 1234, currency: "USD", provider: "test", reasoningOutputTokens: 0,
          priceStatus: "priced", scope: "turn", source: "live", status: "finalized",
        })) }),
      },
      admin: {
        readApplications: async () => ({ editors: [{ id: "vscode", name: "VS Code" }], terminals: [] }),
        getLoadStatus: async () => ({ cpuCount: 8, loadAvg1: 2 }),
      },
      ...(peerAdmin && {
        outpostHost: {
          modelSync: vi.fn(async () => true),
          update: vi.fn(async () => true),
          shutdown: vi.fn(async () => true),
        },
      }),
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
      readReview: () => undefined,
      research: { listMathosSwarms: async () => ({ ok: true, swarms: [{ session: "s", swarm: "alpha" }] }) },
      factoryProjects: async () => ({ projects: [{ ownerProjectKey: "pr", label: "Example", repositoryKey: "github.com/a/b" }] }),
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
        assertAgentMessageWithinThreadAccess: vi.fn(async () => {}),
        assertProjectAcceptsThreadMessage: vi.fn(), getTurnError: vi.fn(), hasQueuedTurn: async () => queued,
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
        resolveNextTurnExecutionMode: vi.fn(async () => "default" as const),
        resolveTurnExecutionMode: vi.fn(async () => "default" as const),
        resolveThread: async () => ({ id: "t", source: "codex", linkedDirectories: [{ path: root }] }),
        readHistoryTail: vi.fn(async (request: TailRequest) => {
          if (reads.has(request.threadId)) await reads.get(request.threadId);
          return replayTail(request, entries as AppServerThreadEntry[]);
        }),
        readThread: async ({ threadId }: { threadId: string }) => {
          if (reads.has(threadId)) await reads.get(threadId);
          return { ...thread, threadId, replay: { entries, messages: [], pagination: { hasPreviousPage: false } } };
        },
      },
      receiveAttachment: received,
    } as unknown as Host["desktop"];
    const turnStore = new SqliteDurableTurnRequestStore(db);
    const binding = bindOwnerTurnInbox(local, desktop.registry, {}, turnViewers, turnStore, () => undefined);
    desktop.durableTurns = binding.service;
    close.push(binding.unsubscribe);
    // The viewer created this thread before switching to a gateway.
    if (local === "owner") {
      mkdirSync(join(root, local));
      const name = createHash("sha256").update(JSON.stringify([thread.backend, thread.threadId])).digest("hex");
      writeFileSync(join(root, local, name), "viewer");
    }
    const connections = new Map<string, Parameters<Host["connected"]>[0]>();
    const bindings = new Map<string, string>();
    const receiveEnvelope = vi.fn((_envelope: FederationProtocolEnvelope): void => legacy());
    const inheritedOrigin = vi.fn((_actor: string, _via: string): string | undefined => undefined);
    const untrusted = new Set<string>();
    const hostPolicy: { executionModes?: ReturnType<NonNullable<Host["executionModes"]>> } = {};
    const queueOutcomes: AgentEvent[] = [];
    const queueOutcomeListeners = new Set<(event: AgentEvent) => void>();
    const engine = bindDesktopEngine(policy, carrier, {
      routedThreadsVersion: () => ownerThreadsVersion ?? carrier.profiles.get(2),
      routedTcpVersion: () => routedTcpVersion(),
      routedGitVersion: () => routedGitVersion(),
      routedHistory: (peer, via) => routedHistory(peer, via),
      desktop, inheritedOrigin, originRoot: join(root, local), directory: () => [], resourceCheckoutProtocol: () => undefined,
      full: () => true, capabilities: () => caps, permissions: () => permissions,
      ...(peerAdmin && { allowPeerAdmin: () => true }),
      executionModes: () => hostPolicy.executionModes,
      routing: { local, next: peer => routes.get(peer), revoked: peer => untrusted.has(peer),
        source: (peer, via) => routes.get(peer) === via ? sourceCapabilities.get(peer) ?? caps : undefined },
      callbacks: () => ({ onEnvelope: receiveEnvelope }), connected(connection) { connections.set(connection.peerId, connection); }, disconnected() {},
      todos: async () => [], dependencies: async () => [],
      services: () => services, pty: () => pty, output: vi.fn(),
      queueOutcome(event) {
        queueOutcomes.push(event);
        for (const fn of queueOutcomeListeners) fn(event);
      },
    });
    close.push(() => engine.dispose());
    return {
      hostPolicy, identity, pem, engine, inheritedOrigin, connections, bindings, receiveEnvelope, pty: pty!, writers, ack,
      services, threadExists, allowForwarding, threadNamesPort,
      screen, desktop, carrier, routes, sourceCapabilities, permissions, listeners, caps, entries, turnViewers, turnStore, reads,
      queueOutcomes, reapServices: () => reap?.(),
      onQueueOutcome: (fn: (event: AgentEvent) => void) => {
        queueOutcomeListeners.add(fn);
        return () => { queueOutcomeListeners.delete(fn); };
      },
      untrust: (peer: string) => { untrusted.add(peer); },
    };
  }

  type Node = ReturnType<typeof node>;
  async function link(a: Node, b: Node) {
    let revoked = false;
    const traffic = historyTraffic();
    let capture: ((deliver: () => void) => void) | undefined;
    let dispatch: number | undefined;
    const receive = vi.fn((envelope: FederationProtocolEnvelope): void => legacy(envelope));
    let transport: ReturnType<NonNullable<Node["carrier"]["adaptClient"]>> | undefined;
    function connect(here: Node, there: Node, remote: () => Session, dial = false) {
      here.routes.set(there.identity.id, there.identity.id);
      const trusted = trustedPeerPin(there.identity.id, there.pem, "full", here.caps, here.permissions);
      const grants = factoryGrant === undefined ? undefined : desktopGatewayGrants(trusted.scopes, 0n);
      const pin = !grants ? there.identity : dial ? { ...trusted, scopes: grants.pinScopes } : trusted;
      return new Session({
        pause() {}, resume() {}, close() {},
        write(data, done) {
          traffic.count(dial ? "up" : "down", data);
          const deliver = () => { remote().receive(data); done(); };
          if (!dial && capture) {
            const hold = capture;
            capture = undefined;
            hold(deliver);
          } else queueMicrotask(deliver);
        },
      }, {
        ...here.carrier,
        ...(here === owner && ownerFeatureMask !== undefined && { features: here.carrier.features & ownerFeatureMask }),
        ...(here === owner && (ownerThreadsVersion || ownerTcpVersion || (published && "git" in published)) && {
          profiles: new Map([
            ...here.carrier.profiles,
            ...(ownerThreadsVersion ? [[2, ownerThreadsVersion] as const] : []),
            ...(ownerTcpVersion ? [[11, ownerTcpVersion] as const] : []),
            ...(published && "git" in published ? [[5, published.git] as const] : []),
          ]),
        }),
        ...(published && "threads" in published && here.identity.id === published.side && {
          profiles: new Map(here.carrier.profiles).set(2, published.threads),
        }),
        ...(published && "tcp" in published && here.identity.id === published.side && {
          profiles: new Map(here.carrier.profiles).set(11, published.tcp),
        }),
        ...(published && "connect" in published && here.identity.id === published.side && {
          profiles: new Map(Array.from({ length: 13 }, (_, i) => [i + 1, i === 1 ? 2 : i === 12 ? published.connect : 1] as const)),
          features: 0x1e8n,
        }),
        identity: here.identity, pins: () => revoked ? [] : [pin],
        scopes: readOnlyScopes ?? (dial && grants ? grants.requestScopes : here.carrier.scopes),
        receiveScopes: readOnlyScopes ?? here.carrier.receiveScopes,
        async handle(frame, abort, session) {
          observe?.(here.identity.id, there.identity.id, frame);
          if (frame.lane === 3) methods.push(here.identity.id + ":" + frame.frameType);
          if (frame.lane === 2 && frame.frameType === 1) {
            const method = String(body(frame.payload).get(1));
            if (!dial && method === "command.dispatch") dispatch = frame.streamId;
            methods.push(method);
          }
          await here.carrier.handle(frame, abort, session);
        },
        ready(session) {
          if (dial) transport = here.carrier.adaptClient!(session, { onEnvelope: receive });
          here.carrier.ready!(session);
          if (session.sessionBindingId) here.bindings.set(there.identity.id, String(++bindingSequence));
        },
      }, dial ? there.identity : undefined);
    }
    const server: Session = connect(b, a, () => client);
    const client: Session = connect(a, b, () => server, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    // Hold the encrypted dispatch reply on the final wire, after forwarding
    // and authorization. Let staging, probes and all other RPCs run normally.
    function holdReply() {
      const held = Promise.withResolvers<() => void>();
      const send = server.send.bind(server);
      const spy = vi.spyOn(server, "send").mockImplementation((frame, collection) => {
        if (frame.lane === 2 && frame.frameType === 2 && frame.streamId === dispatch) {
          spy.mockRestore();
          capture = held.resolve;
        }
        send(frame, collection);
      });
      return held.promise;
    }
    function disconnect() {
      client.close();
      server.close();
    }
    function revoke() {
      revoked = true;
      server.refresh();
    }
    return { server, client, receive, holdReply, disconnect, revoke, transport: transport!, pin: a.identity,
      traffic, returnBytes: () => traffic.counts.downBytes, returnWrites: () => traffic.counts.downWrites,
      send: vi.spyOn(client, "sendStream") };
  }
  const viewer = node("viewer");
  const owner = node("owner");
  const gateway = routed ? node("gateway") : undefined;
  const last = await link(gateway ?? viewer, owner);
  const first = gateway ? await link(viewer, gateway) : last;
  routedTcpVersion = () => gateway?.engine.directorySupport("owner")?.profiles?.get(11);
  routedGitVersion = () => gateway?.engine.directorySupport("owner")?.profiles?.get(5);
  function follow(relay: typeof viewer) {
    routedHistory = (peer, via) => {
      if (via !== relay.identity.id) return;
      const remote = relay.engine.directorySupport(peer);
      const revision = relay.bindings.get(peer);
      return remote && revision ? { features: remote.features, revision } : undefined;
    };
  }
  if (gateway) {
    follow(gateway);
    viewer.routes.set("owner", "gateway");
    owner.routes.set("viewer", "gateway");
  }
  async function alternate(id: string, from = viewer) {
    const relay = gateway?.identity.id === id ? gateway : node(id);
    const last = await link(relay, owner);
    const first = await link(from, relay);
    function select() {
      if (from === viewer) {
        routedTcpVersion = () => relay.engine.directorySupport("owner")?.profiles?.get(11);
        routedGitVersion = () => relay.engine.directorySupport("owner")?.profiles?.get(5);
        follow(relay);
      }
      from.routes.set("owner", id);
      if (from !== viewer) relay.routes.set("viewer", from.identity.id);
      owner.routes.set("viewer", id);
    }
    return { first, last, relay, select };
  }
  const native = () => viewer.engine.client("owner");
  const openBackend = () => new DesktopRemoteBackend(native, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }), async response => response);
  resetPwf3Telemetry();
  return { db, alternate, reconnect: () => link(viewer, gateway ?? owner), relinkOwner: () => link(gateway ?? viewer, owner), backend: openBackend(), openBackend, viewer, gateway, client: native()!, root, first, last, owner, methods, received, submitTurn, renameThread, legacy };
}

type Graph = Awaited<ReturnType<typeof network>>;

export function legacyClient({ owner, gateway }: Graph,
  transform?: ConstructorParameters<typeof FederationRemoteBackendClient>[1], relayBothWays = false) {
  const sourcePeerId = gateway?.identity.id ?? "viewer";
  const router = new FederationRouter({
    localInstanceId: "owner", trustedRelayPeerId: gateway?.identity.id,
    methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    additionalRequiredCapabilities: additionalFederationBackendCapabilities,
  });
  const capabilities: FederationCapability[] = ["turn_control"];
  const deliver = (envelope: FederationProtocolEnvelope) => {
    void router.routeEnvelope({ envelope, sourcePeerId });
  };
  const relay = relayBothWays && gateway ? new FederationRouter({ localInstanceId: sourcePeerId }) : undefined;
  const wireVersion = 1;
  const copy = (envelope: FederationProtocolEnvelope) => codec.decodeEnvelope(codec.encodeEnvelope(envelope))!;
  const forward = (sourcePeerId: string, envelope: FederationProtocolEnvelope) => {
    void relay!.routeEnvelope({ sourcePeerId, envelope });
  };
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope(envelope) {
      if (relay) return forward("viewer", copy(envelope));
      deliver(copy(gateway ? { ...envelope, hopCount: 1 } : envelope));
    },
  });
  if (relay && gateway) {
    relay.registerConnection({
      peerId: "owner", capabilities: gateway.caps, wireVersion,
      sendEnvelope: envelope => deliver(copy(envelope)),
    });
    relay.registerConnection({
      peerId: "viewer", capabilities: gateway.caps, wireVersion,
      sendEnvelope(envelope) {
        rpc.receiveEnvelope(copy(envelope));
      },
    });
  }
  router.registerConnection({
    peerId: sourcePeerId, capabilities, wireVersion,
    sendEnvelope(envelope) {
      if (!relay) rpc.receiveEnvelope(envelope);
      else forward("owner", copy(envelope));
    },
  });
  registerFederationBackendHandlers({
    router, backend: owner.desktop.backend as Parameters<typeof registerFederationBackendHandlers>[0]["backend"],
    ownerHost: () => ownerCapabilities(owner.desktop.registry),
    durableTurnRequests: owner.desktop.durableTurns,
  });
  return { engine: new FederationRemoteBackendClient(rpc, transform), capabilities, router, rpc, relay };
}
