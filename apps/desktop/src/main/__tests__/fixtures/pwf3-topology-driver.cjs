const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

// Prevent accidental provider or other external requests even if a fixture
// boundary changes. Unix sockets are local as well.
const outbound = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const address = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof address === "number" && typeof args[1] === "string" ? args[1] : address?.host;
  if (![undefined, "localhost", "127.0.0.1", "::1"].includes(host)) {
    outbound.push(host);
    throw new Error("The federation fixture only permits loopback connections");
  }
  return connect.apply(this, args);
};

const paths = [];
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  if (event === "upgrade") paths.push(args[0].url);
  return emit.call(this, event, ...args);
};

const app = require(path.join(process.argv[2], "dist/index.js"));

// Observe decrypted inbound frames before application dispatch. Keep only
// counters so the probe cannot retain sessions, frames or shell contents.
const frames = {};
const dispatch = app.Session.prototype.dispatch;
app.Session.prototype.dispatch = function (frame, ...args) {
  const { lane, frameType, streamId, payload } = frame;
  const method = lane === 2 && frameType === 1 ? app.body(payload).get(1) : frameType;
  const key = [this.peer, lane, method, lane === 4 && streamId >= 0x40000000 ? "relay" : "plain"].join("/");
  frames[key] = (frames[key] ?? 0) + 1;
  return dispatch.call(this, frame, ...args);
};

async function run() {
  await app.prepareOutpostProfile("t");
  const services = await app.startHeadlessHost(undefined, { manageSignals: false });
  const runtime = services.federationRuntime;
  const migrations = [];
  let directoryFrames = 0;
  const events = [];
  const terminalEvents = [];
  runtime.onRemoteBackendEvent(event => events.push(event));
  runtime.onRemotePtyEvent(event => terminalEvents.push(event));
  const tcpServers = new Set();
  const receiveEnvelope = runtime.receiveEnvelope.bind(runtime);
  runtime.receiveEnvelope = (envelope, from) => {
    if (envelope.method === "federation.pwf3.prepareMigration" && envelope.kind === "request") migrations.push(from);
    if (envelope.method === "federation.peerDirectoryPage") directoryFrames++;
    return receiveEnvelope(envelope, from);
  };
  const target = instanceId => ({ scope: "remote", instanceId });
  let readAbort;
  let blocked = "idle";
  const stored = runtime.safeGetStoredPeer.bind(runtime);
  const navigation = runtime.navigationPeer.bind(runtime);
  let reads = 0;
  const calls = {
    measureCapabilities: ({ source, advertised, granted }) => {
      reads = 0;
      const peer = navigation(source);
      const capabilities = new Proxy(granted, {
        get(array, key) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return array[key];
        },
      });
      runtime.navigationPeer = id => id !== source ? navigation(id) :
        { ...peer, remembered: { ...peer.remembered, capabilities: advertised } };
      runtime.safeGetStoredPeer = id => id !== source ? stored(id) : { ...peer.remembered, capabilities };
    },
    capabilityReads: () => {
      runtime.safeGetStoredPeer = stored;
      runtime.navigationPeer = navigation;
      return reads;
    },
    holdRead: source => {
      const pool = app.getDesktopNavigationQueryPool();
      const original = pool.readPwf3;
      pool.readPwf3 = function (peer, request, signal, load) {
        if (source !== peer) return original.call(this, peer, request, signal, load);
        pool.readPwf3 = original;
        blocked = "started";
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
          blocked = "cancelled";
          reject(signal.reason);
        }, { once: true }));
      };
    },
    blocked: () => blocked,
    cancel: () => readAbort.abort(),
    cancellableRead: ({ id, request }) => {
      readAbort = new AbortController();
      return runtime.application.reader(id).read(request, 5000, readAbort.signal);
    },
    async state() {
      const { instanceId, listenUrl, status, peers } = await runtime.health();
      const direct = Object.fromEntries(peers.flatMap(peer => {
        const connection = runtime.router?.getConnection(peer.id);
        return connection ? [[peer.id, { checkout: connection.resourceCheckoutProtocol, barrier: connection.streamBarrier,
          capabilities: connection.capabilities }]] : [];
      }));
      return { instanceId, listenUrl, status, direct, peers: runtime.listVisiblePeers(),
        error: runtime.lastConnectionError, endpoint: runtime.gatewayUrl,
        upstream: runtime.gatewayInstanceId, pwf3: runtime.pwf3Session?.peer,
        paths, migrations, outbound, directoryFrames, peerStatusListeners: runtime.peerStatusListeners.size };
    },
    health: () => runtime.health(),
    telemetry: () => runtime.readFederationTelemetry({ includeCounters: false }),
    noObserver: fail => {
      runtime.pwf3Observability.stop();
      runtime.pwf3Observability.observeSession = () => {
        if (fail) throw new Error("fixture diagnostic sink unavailable");
      };
    },
    configure: async federation => {
      await services.settings.writeConfigPatchTargeted({ federation });
      await services.onConfigPatchWritten({ federation });
    },
    shells: () => Boolean(runtime.pwf3Session.peerReceiveScopes & 64n),
    frames: () => frames,
    usage: () => {
      global.gc();
      return { heap: process.memoryUsage().heapUsed, listeners: runtime.peerStatusListeners.size,
        abort: require("node:events").getEventListeners(runtime.pwf3Session.signal, "abort").length };
    },
    denyWorkspace: () => runtime.pwf3Session.narrow(runtime.pwf3Session.receiveScopes & ~16n, true),
    invite: () => runtime.generateInvite({}),
    pair: invite => runtime.importInvite(invite),
    upgrade: async () => {
      await services.settings.writeConfigPatchTargeted({ federation: { protocolMode: "auto" } });
      await runtime.restart();
    },
    disconnect: () => runtime.pwf3Session.close(),
    retry: id => runtime.retryHandoffNow(id),
    backend: ({ id, method, params }) => runtime.remoteBackend(target(id))[method](params),
    todo: ({ id, operation, params }) => runtime.requestThreadTodoOperation(target(id), operation, params),
    audit: () => runtime.diagnostics({ limit: 100 }),
    async seedDetail(ref) {
      const overlay = app.getAppOverlayStore();
      const now = Date.now();
      await overlay.setThreadPullRequests({ ...ref, prs: [{ provider: "github.com", org: "fixture-org", repo: "fixture-repo",
        number: 27, title: "Fixture pull request", state: "unknown", lifecycleState: "open",
        url: "https://github.com/fixture-org/fixture-repo/pull/27", explicitlyAttached: true }], fetchedAt: now });
      await overlay.upsertThreadSubAgent({ ...ref, subAgent: { monitorId: "fixture-monitor", task: "Check the fixture",
        displayTitle: "Fixture monitor", status: "success", createdAt: now, updatedAt: now } });
      await overlay.appendPermissionTransition({ ...ref, transition: { id: "fixture-transition", fromExecutionMode: "default",
        toExecutionMode: "auto", status: "applied", occurredAt: now } });
      services.registry.invalidateThreadListCache(ref.backend);
    },
    subscribe: ({ id, ref }) => runtime.setEventSubscriptions("fixture", [{ sourceInstanceId: id,
      eventClasses: ["transcript"], threadSelection: { kind: "threads", threads: [ref] } }]),
    subscribed: id => runtime.receivedEventStreams.has(id),
    unsubscribe: () => runtime.setEventSubscriptions("fixture", []),
    events: () => events.splice(0),
    pty: ({ id, operation, params }) => runtime.remotePty(target(id))[operation](params),
    terminalEvents: () => terminalEvents.splice(0),
    async echo(ref) {
      const server = net.createServer(socket => socket.pipe(socket));
      tcpServers.add(server);
      await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
      return runtime.threadServices().advertise(ref, { name: "fixture-echo", protocol: "tcp", port: server.address().port });
    },
    service: params => runtime.threadServiceAction(111, params),
    resetTerminal: ({ id, sessionId }) => {
      runtime.application.terminalExited(id, sessionId, "owner");
      return Boolean(runtime.ptyService.sessionsById.get(sessionId)?.rawOutput);
    },
    async push({ id, source, name, disconnectAtCheckpoint }) {
      let dropped = false;
      let resumedFromBytes;
      const receipt = await runtime.pushFile(target(id), source, name, {
        signal: AbortSignal.timeout(12_000),
        onTransferProgress(progress) {
          resumedFromBytes = progress.resumedFromBytes;
          if (disconnectAtCheckpoint && !dropped && progress.bytesCommitted > 0 && progress.bytesCommitted < progress.bytesTotal) {
            dropped = true;
            runtime.pwf3Session.close();
          }
        },
      });
      return { ...receipt, dropped, resumedFromBytes };
    },
    pull: ({ id, params }) => runtime.pullMarkdownFile(target(id), params),
    readCollection: async ({ id, request, ref }) => {
      const scoped = ref ? { ...request, scope_params: new Map([[1, ref.threadId], [2, ref.backend]]) } : request;
      const ipc = await app.readRemoteCollectionIpc(app.encodeCbor(app.requestMap(scoped)),
        read => runtime.readPwf3Collection(target(id), read));
      const result = ipc.ok ? app.decodeCollectionResponse(ipc.value) : ipc;
      return result.ok ? {
        ok: true, count: result.value.items?.length, seq: Number(result.value.resume_seq),
        firstKeys: result.value.items?.[0] instanceof Map ? [...result.value.items[0].keys()] : undefined,
      } : result;
    },
  };
  process.on("message", async request => {
    try {
      if (request.method === "stop") {
        await app.shutdownHeadlessHost("pwf3-topology");
        for (const server of tcpServers) server.close();
        if (outbound.length) throw new Error(`Attempted external connections: ${outbound.join(", ")}`);
        process.disconnect();
        return;
      }
      const result = await calls[request.method](request.params);
      process.send({ id: request.id, result });
    } catch (error) {
      if (request.method === "stop") {
        console.error(error);
        process.exitCode = 1;
        process.disconnect();
      } else process.send({ id: request.id, error: `${request.method} ${request.params?.method ?? ""}: ${error.message}` });
    }
  });
  process.send({ ready: true });
}

run().catch(error => {
  process.send({ startupError: error.message });
  process.exitCode = 1;
  process.disconnect();
});
