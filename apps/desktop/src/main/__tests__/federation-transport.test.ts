import { FederationShutdown } from "../federation/federation-shutdown";
import { setFederationTrafficCapture, snapshotFederationTrafficHistory } from "../federation/federation-traffic-capture";
import net from "node:net";
import { EventEmitter } from "node:events";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEDERATION_PROTOCOL_VERSION,
  FEDERATION_TRANSPORT_VERSION,
  type FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import {
  buildFederationGatewayAcceptedMessage,
  buildFederationGatewayChallengeMessage,
  buildFederationProofMessage,
  createFederationEnrollmentInvite,
} from "../federation/federation-enrollment";
import {
  generateFederationIdentityKeyPair,
  signFederationMessage,
} from "../federation/federation-identity";
import {
  generateNoiseStaticKeyPair,
  NoiseIKHandshake,
} from "../federation/federation-noise";
import { FederationSessionRegistry } from "../federation/federation-session-state";
import { FederationStore } from "../storage/federation-store";
import {
  connectFederationClient,
  FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES,
  federationTransportCodecForTest,
  FederationGatewayWebSocketServer,
  FederationSocketKeepalive,
  waitForFederationSendCapacity,
  type FederationGatewayConnection,
  type FederationKeepaliveSocket,
} from "../federation/federation-transport";
import { StateDb } from "../state/state-db";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const transportLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => transportLog }));

let stateDb: StateDb;
let store: FederationStore;
let server: FederationGatewayWebSocketServer | undefined;
let rawServer: WebSocketServer | undefined;
let gatewayKeyPair: ReturnType<typeof generateFederationIdentityKeyPair>;

/**
 * One loopback request on a connection it owns. Global fetch and
 * http.globalAgent pool keep-alive sockets, so a worker stalled past the
 * server's keep-alive window reused a socket the server was closing, and the
 * request failed with ECONNRESET on Windows.
 */
function requestGateway(
  port: number,
  headers: http.OutgoingHttpHeaders,
): Promise<{ status?: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, headers, agent: false }, (incoming) => {
      incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers }));
      incoming.on("error", reject);
      incoming.resume();
    });
    request.on("error", reject);
  });
}

it.each(["http", "websocket"])("waits for both server close callbacks when %s closes first", async (first) => {
  server = new FederationGatewayWebSocketServer({
    gatewayInstanceId: "gateway_one",
    gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
    gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
    host: "127.0.0.1",
    port: 0,
    store,
    onEnvelope: vi.fn(),
  });
  const client = { close: vi.fn(), terminate: vi.fn() };
  const clients = new Set([client]);
  let finishWebSocketClose!: () => void;
  let finishHttpClose!: () => void;
  const httpClose = vi.fn((callback: () => void) => { finishHttpClose = callback; });
  Object.assign(server, {
    wsServer: { clients, close: (callback: () => void) => { finishWebSocketClose = callback; } },
    httpServer: { close: httpClose, closeAllConnections: vi.fn() },
  });
  vi.useFakeTimers();
  try {
    let stopped = false;
    const pending = server.stop().then(() => { stopped = true; });
    expect(httpClose).toHaveBeenCalledOnce();
    expect(client.close).toHaveBeenCalledOnce();
    expect(client.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(client.terminate).toHaveBeenCalledOnce();
    const [finishFirst, finishLast] = first === "http"
      ? [finishHttpClose, finishWebSocketClose]
      : [finishWebSocketClose, finishHttpClose];
    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finishLast();
    await pending;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("releases the listener when a connected peer stops reading", async () => {
  server = new FederationGatewayWebSocketServer({
    gatewayInstanceId: "gateway_one",
    gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
    gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
    host: "127.0.0.1",
    port: 0,
    store,
    onEnvelope: vi.fn(),
  });
  const { url } = await server.start();
  const socket = new WebSocket(url);
  try {
    await waitForSocketOpen(socket);
    socket.pause();
    await server.stop();
  } finally {
    socket.terminate();
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  stateDb = openInMemoryStateDb();
  store = new FederationStore(stateDb);
  gatewayKeyPair = generateFederationIdentityKeyPair();
});

afterEach(async () => {
  setFederationTrafficCapture(false);
  await server?.stop();
  server = undefined;
  for (const client of rawServer?.clients ?? []) {
    client.terminate();
  }
  await new Promise<void>((resolve) => rawServer?.close(() => resolve()) ?? resolve());
  rawServer = undefined;
  stateDb.close();
});

describe("federation transport", () => {
  it.each([true, false].flatMap((peerRelay) => [true, false].flatMap((receiverRelay) =>
    (["full", "contained"] as const).map((role) => ({ peerRelay, receiverRelay, role })))))(
    "retains authenticated relay support independently of authority ($peerRelay, $receiverRelay, $role)",
    async ({ peerRelay, receiverRelay, role }) => {
      const peer = generateFederationIdentityKeyPair();
      const connected = Promise.withResolvers<FederationGatewayConnection>();
      createFederationEnrollmentInvite({ store, token: "relay-support-token", gatewayInstanceId: "gateway_one",
        generatedAt: Date.now(), expiresAt: Date.now() + 60_000, permissionRole: role });
      server = new FederationGatewayWebSocketServer({ gatewayInstanceId: "gateway_one",
        gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem, gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        host: "127.0.0.1", port: 0, store, supportedCapabilities: receiverRelay ? ["remote_window", "gateway_relay"] : ["remote_window"],
        onConnection: connected.resolve,
      });
      const { url } = await server.start();
      const client = await connectFederationClient({ url, mode: "enroll", gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, peerInstanceId: "outpost", publicKeyPem: peer.publicKeyPem,
        privateKeyPem: peer.privateKeyPem, capabilities: peerRelay ? ["remote_window", "gateway_relay"] : ["remote_window"],
        role: "client", inviteToken: "relay-support-token", onEnvelope: () => {},
      });
      try {
        const connection = await connected.promise;
        expect(connection).toHaveProperty("relaySupported", peerRelay && receiverRelay);
        expect(connection.capabilities.includes("gateway_relay")).toBe(peerRelay && receiverRelay && role === "full");
        expect(client.capabilities.includes("gateway_relay")).toBe(peerRelay && receiverRelay && role === "full");
      } finally { client.close(); }
    },
  );

  it("disables Cloudflare HTTP and upgrades while leaving direct ingress available", async () => {
    let enabled = false;
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one", gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, host: "127.0.0.1", port: 0, store,
      cloudflareEnabled: () => enabled,
    });
    const { url, port } = await server.start();
    const probe = server.securityProbes.arm();
    const headers = { "cf-ray": "test-ray", "x-pwragent-security-probe": probe.id };
    const response = await requestGateway(port, headers);
    expect(response.status).toBe(403);
    expect(probe.observed()).toBe(false);
    // Model the server-owned socket through its write completion. Both paths
    // bypass ws, so the gateway must release it once the response is flushed.
    const listener = (server as unknown as { httpServer: http.Server }).httpServer;
    for (const upgradeHeaders of [headers, { "x-pwragent-security-probe": probe.id }]) {
      const socket = { end: vi.fn(), destroy: vi.fn() };
      listener.emit("upgrade", { headers: upgradeHeaders }, socket, Buffer.alloc(0));
      expect(socket.destroy).not.toHaveBeenCalled();
      const [, flushed] = socket.end.mock.calls[0];
      flushed();
      expect(socket.destroy).toHaveBeenCalledOnce();
    }
    const rejected = new WebSocket(url, { headers });
    const status = await new Promise<number>((resolve, reject) => {
      rejected.on("unexpected-response", (_request, incoming) => { incoming.resume(); resolve(incoming.statusCode ?? 0); rejected.terminate(); });
      rejected.on("error", reject);
    });
    expect(status).toBe(403);
    const direct = await requestGateway(port, { "x-pwragent-security-probe": probe.id });
    expect(direct.status).toBe(204);
    enabled = true;
    const allowed = await requestGateway(port, headers);
    expect(allowed.status).toBe(204);
    probe.close();
  });

  it("ends only Cloudflare connections when gateway access is disabled", () => {
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one", gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, host: "127.0.0.1", port: 0, store,
    });
    const external = { via: "cloudflare-tunnel", terminate: vi.fn() };
    const direct = { terminate: vi.fn() };
    Object.assign(server, { connections: new Map([["external", external], ["direct", direct]]) });
    server.closeCloudflareConnections();
    expect(external.terminate).toHaveBeenCalledOnce();
    expect(direct.terminate).not.toHaveBeenCalled();
  });

  it("observes armed HTTP and upgrade probes before federation admission", async () => {
    const onEnvelope = vi.fn();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      onEnvelope,
    });
    const { port } = await server.start();
    for (const upgrade of [false, true]) {
      const probe = server.securityProbes.arm();
      try {
        const response = await requestGateway(port, {
          "X-PwrAgent-Security-Probe": probe.id,
          ...(upgrade ? { Connection: "Upgrade", Upgrade: "websocket" } : {}),
        });
        expect({ status: response.status, proof: response.headers["x-pwragent-probe-proof"] })
          .toEqual({ status: 204, proof: probe.proof });
        expect(probe.observed()).toBe(true);
        expect(onEnvelope).not.toHaveBeenCalled();
      } finally { probe.close(); }
    }
    const ordinary = await requestGateway(port, { "X-PwrAgent-Security-Probe": "unarmed" });
    expect(ordinary.status).toBe(404);
    expect(ordinary.headers).not.toHaveProperty("x-pwragent-probe-proof");
  });

  it("encodes blob bytes as a binary tail and rejects blob JSON envelopes", () => {
    const data = Buffer.from([0, 1, 2, 0xff]);
    const envelope = {
      id: "blob-codec",
      kind: "blob_chunk" as const,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_000,
      transferId: "transfer-1",
      chunkIndex: 0,
      chunkCount: 1,
      totalSize: data.byteLength,
      sha256: "0".repeat(64),
      name: "screen.png",
      inputType: "localImage" as const,
      data,
    };

    const wire = federationTransportCodecForTest.encodeEnvelope(envelope);
    expect(wire.subarray(0, 8).toString("ascii")).toBe("PWRBLOB1");
    const headerLength = wire.readUInt32BE(8);
    const header = JSON.parse(wire.subarray(12, 12 + headerLength).toString("utf8"));
    expect(header.envelope).not.toHaveProperty("data");
    expect(JSON.stringify(header)).not.toContain(data.toString("base64"));
    expect(wire.subarray(12 + headerLength)).toEqual(data);
    expect(federationTransportCodecForTest.decodeEnvelope(wire)).toEqual(envelope);

    const jsonWire = Buffer.from(JSON.stringify({
      kind: "envelope",
      envelope,
    }), "utf8");
    expect(federationTransportCodecForTest.decodeEnvelope(jsonWire)).toBeUndefined();
  });

  it("carries service stream bytes raw after the header, never as JSON", () => {
    const data = Buffer.from([0, 1, 2, 0xff, 0x7b]);
    const envelope = {
      id: "service-codec",
      kind: "service_data" as const,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 1_000,
      streamId: "stream-1",
      seq: 3,
      fin: true,
      data,
    };

    const wire = federationTransportCodecForTest.encodeEnvelope(envelope);
    expect(wire.subarray(0, 8).toString("ascii")).toBe("PWRBLOB1");
    const headerLength = wire.readUInt32BE(8);
    const header = JSON.parse(wire.subarray(12, 12 + headerLength).toString("utf8"));
    expect(header.envelope).not.toHaveProperty("data");
    expect(wire.subarray(12 + headerLength)).toEqual(data);
    expect(federationTransportCodecForTest.decodeEnvelope(wire)).toEqual(envelope);
    // An empty FIN frame is still a binary frame.
    const fin = { ...envelope, seq: 4, data: new Uint8Array(0) };
    expect(federationTransportCodecForTest.decodeEnvelope(federationTransportCodecForTest.encodeEnvelope(fin)))
      .toMatchObject({ kind: "service_data", seq: 4, data: Buffer.alloc(0) });

    const jsonWire = Buffer.from(JSON.stringify({ kind: "envelope", envelope }), "utf8");
    expect(federationTransportCodecForTest.decodeEnvelope(jsonWire)).toBeUndefined();
  });

  it("negotiates shutdown notices and delivers the deadline before a Going Away close", async () => {
    const clientKeys = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store, token: "shutdown-invite", gatewayInstanceId: "gateway_one",
      generatedAt: Date.now(), expiresAt: Date.now() + 60_000,
    });
    let connection!: FederationGatewayConnection;
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one", gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, host: "127.0.0.1", port: 0, store,
      onConnection: (peer) => { connection = peer; },
    });
    const { url } = await server.start();
    let deliver!: (e: FederationProtocolEnvelope) => void;
    const delivered = new Promise<FederationProtocolEnvelope>((resolve) => { deliver = resolve; });
    let close!: (code: number | undefined) => void;
    const closed = new Promise<number | undefined>((resolve) => { close = resolve; });
    const client = await connectFederationClient({
      url, mode: "enroll", gatewayInstanceId: "gateway_one", gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one", privateKeyPem: clientKeys.privateKeyPem, publicKeyPem: clientKeys.publicKeyPem,
      capabilities: ["shutdown_notice"], inviteToken: invite.token, label: "Fixture client", role: "client",
      onEnvelope: deliver, onClose: (info) => close(info?.code),
    });
    expect(client.capabilities).toContain("shutdown_notice");
    const shutdown = new FederationShutdown({
      instanceId: () => "gateway_one", connections: () => [connection], label: () => "Fixture gateway", changed: () => {},
    });
    const deadlineAt = Date.now() + 10_000;
    shutdown.begin(deadlineAt);
    await expect(delivered).resolves.toMatchObject({ kind: "notification", method: "federation/shutdown", params: { state: "scheduled", deadlineAt } });
    await server.stop();
    await expect(closed).resolves.toBe(1001);
  });

  it("authenticates a client and carries protocol envelopes", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    let closeCount = 0;
    let lastCloseInfo: { code: number; reason: string } | undefined;
    let resolveClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-transport",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received = new Promise<FederationProtocolEnvelope>((resolve) => {
      server = new FederationGatewayWebSocketServer({
        gatewayInstanceId: "gateway_one",
        gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        host: "127.0.0.1",
        port: 0,
        store,
        onEnvelope: (envelope, connection) => {
          expect(connection.peerDirectoryPaging).toBe(true);
          expect(connection.navigationQueryProtocol).toBe(2);
          connection.sendEnvelope({
            id: "response-1",
            kind: "response",
            requestId: envelope.id,
            protocolVersion: 1,
            sourceInstanceId: "gateway_one",
            targetInstanceId: connection.peerId,
            createdAt: 2_000,
            result: { ok: true },
          });
          resolve(envelope);
        },
      });
    });
    const { url } = await server!.start();

    const reply = new Promise<FederationProtocolEnvelope>((resolve) => {
      void connectFederationClient({
        url,
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        onEnvelope: resolve,
        onClose: (info) => {
          closeCount += 1;
          lastCloseInfo = info;
          resolveClosed?.();
        },
      }).then((client) => {
        client.sendEnvelope({
          id: "request-1",
          kind: "request",
          method: "thread.list",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        });
      });
    });

    await expect(received).resolves.toMatchObject({
      id: "request-1",
      kind: "request",
      sourceInstanceId: "client_one",
    });
    await expect(reply).resolves.toMatchObject({
      kind: "response",
      requestId: "request-1",
      result: { ok: true },
    });
    expect(store.getPeer("client_one")).toMatchObject({
      status: "connected",
      pinnedPublicKeyPem: clientKeyPair.publicKeyPem,
    });
    expect(store.listAudit({ peerId: "client_one" })).toMatchObject([
      {
        kind: "connected",
        detail: "enroll",
      },
      {
        kind: "connect_attempt",
        detail: "enroll",
      },
    ]);
    expect(server?.closePeer("client_one")).toBe(true);
    await closed;
    expect(closeCount).toBe(1);
    // Revocation closes with its own application code so the client can
    // report "re-pair needed" instead of a generic connection loss.
    expect(lastCloseInfo).toMatchObject({ code: 4002, reason: "revoked" });
    expect(server?.closePeer("client_one")).toBe(false);
  });

  it("does not deliver replayed subscriptions before the caller installs the connection", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store, token: "invite-subscription-ready", gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000, expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one", gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, host: "127.0.0.1", port: 0, store,
      onConnection: (connection) => connection.sendEnvelope({
        id: "replayed-subscription", kind: "notification", method: "federation.eventSubscription",
        params: { eventClasses: ["transcript"], eventStream: { protocol: 1, subscriptionId: "viewer-subscription" } },
        protocolVersion: 1, sourceInstanceId: "gateway_one", targetInstanceId: connection.peerId, createdAt: 0,
      }),
    });
    const { url } = await server.start();
    let installed = false;
    let resolveDelivery!: (ready: boolean) => void;
    const delivered = new Promise<boolean>((resolve) => { resolveDelivery = resolve; });
    const client = await connectFederationClient({
      url, mode: "enroll", gatewayInstanceId: "gateway_one", gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one", privateKeyPem: clientKeyPair.privateKeyPem, publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["event_subscriptions", "thread_detail"], inviteToken: invite.token, label: "Client", role: "client",
      deferReceiving: true,
      onEnvelope: () => resolveDelivery(installed),
    });
    installed = true;
    client.startReceiving();
    client.startReceiving();
    await expect(delivered).resolves.toBe(true);
    client.close();
  });

  it("drains deferred frames in FIFO order without shifting each remaining buffer", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store, token: "invite-deferred-burst", gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000, expiresAt: Date.now() + 60_000,
    });
    let peer!: FederationGatewayConnection;
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one", gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem, host: "127.0.0.1", port: 0, store,
      onConnection: connection => { peer = connection; },
    });
    const { url } = await server.start();
    const count = 32;
    const delivered = Promise.withResolvers<void>();
    const received: string[] = [];
    let socket!: WebSocket;
    const listen = vi.spyOn(WebSocket.prototype, "on");
    const client = await connectFederationClient({
      url, mode: "enroll", gatewayInstanceId: "gateway_one", gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one", privateKeyPem: clientKeyPair.privateKeyPem, publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["event_subscriptions"], inviteToken: invite.token, label: "Client", role: "client",
      deferReceiving: true,
      onEnvelope: envelope => {
        received.push(envelope.id);
        if (received.length === count) delivered.resolve();
      },
    }).finally(() => {
      // Wait for the real client socket to queue the entire burst before draining.
      socket = listen.mock.contexts.find((candidate): candidate is WebSocket =>
        candidate instanceof WebSocket && candidate.url === new URL(url).href)!;
      listen.mockRestore();
    });
    const ready = Promise.withResolvers<void>();
    let arrived = 0;
    socket.on("message", () => { if (++arrived === count) ready.resolve(); });
    const ids = Array.from({ length: count }, (_, index) => "replay-" + index);
    for (const id of ids) peer.sendEnvelope({
      id, kind: "notification", method: "federation.eventSubscription",
      params: { eventClasses: ["transcript"] },
      protocolVersion: 1, sourceInstanceId: "gateway_one", targetInstanceId: peer.peerId, createdAt: 0,
    });
    await ready.promise;
    expect(received).toEqual([]);
    const shift = vi.spyOn(Array.prototype, "shift");
    try {
      client.startReceiving();
      await delivered.promise;
      const shifts = shift.mock.results.filter(result => Buffer.isBuffer(result.value)).length;
      expect(received).toEqual(ids);
      expect(shifts).toBe(0);
    } finally {
      shift.mockRestore();
      client.close();
    }
  });

  it("carries attachment bytes in the binary blob frame instead of JSON", async () => {
    const instanceLabel = vi.fn(() => "must not resolve for ordinary blob chunks");
    const transfers: Array<{ direction: "sent" | "received"; dataByteCount: number; byteCount: number }> = [];
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-binary-blob",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received = new Promise<FederationProtocolEnvelope>((resolve) => {
      server = new FederationGatewayWebSocketServer({
        gatewayInstanceId: "gateway_one",
        gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        instanceLabel,
        host: "127.0.0.1",
        port: 0,
        store,
        onEnvelope: resolve,
        onEnvelopeTransfer: (info) => transfers.push(info),
      });
    });
    const { url } = await server!.start();
    const client = await connectFederationClient({
      url,
      instanceLabel,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["turn_input_blobs"],
      inviteToken: invite.token,
      label: "Client",
      role: "client",
      onEnvelopeTransfer: (info) => transfers.push(info),
    });
    instanceLabel.mockClear();
    const bytes = Buffer.from([0, 1, 2, 0xff]);

    await client.sendEnvelopeWithBackpressure!({
      id: "blob-1",
      kind: "blob_chunk",
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_000,
      transferId: "transfer-1",
      chunkIndex: 0,
      chunkCount: 1,
      totalSize: bytes.byteLength,
      sha256: "0".repeat(64),
      name: "screen.png",
      inputType: "localImage",
      data: bytes,
    });

    await expect(received).resolves.toMatchObject({
      kind: "blob_chunk",
      transferId: "transfer-1",
      data: bytes,
    });
    const expectedBytes = federationTransportCodecForTest.encodeEnvelope(await received).byteLength;
    expect(transfers).toHaveLength(2);
    expect(transfers.map(({ direction, dataByteCount, byteCount }) => ({ direction, dataByteCount, byteCount })))
      .toEqual([
        { direction: "sent", dataByteCount: expectedBytes, byteCount: expectedBytes },
        { direction: "received", dataByteCount: expectedBytes, byteCount: expectedBytes },
      ]);
    expect(instanceLabel).not.toHaveBeenCalled();
    client.close();
  });

  it.each([[false, false, false], [true, false, false], [false, false, true], [true, false, true], [false, true, false], [true, true, false]])("reports correlated frames at both ends (Noise: %s, capture: %s, large: %s)", async (encrypted, capture, large) => {
    const instanceLabel = vi.fn((id: string) => id === "gateway_one" ? "Gateway" : "Client");
    const beforeHistory = snapshotFederationTrafficHistory().trim().split("\n").length;
    // Correlated navigation responses have more diagnostic fields than a
    // history row can retain. Both ends must still identify their peer.
    const method = !capture && !large ? "backend.getNavigationQueryPage" : "thread.list";
    setFederationTrafficCapture(capture);
    const prefix = capture ? "federation captured frame" : "large federation frame";
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const gatewayTransfers: Array<{
      peerId: string;
      direction: "sent" | "received";
      byteCount: number;
      dataByteCount: number;
      envelope: FederationProtocolEnvelope;
    }> = [];
    const clientTransfers: Array<{
      direction: "sent" | "received";
      byteCount: number;
      dataByteCount: number;
      envelope: FederationProtocolEnvelope;
    }> = [];
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-transfer",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      noiseStatic: encrypted ? gatewayNoise : undefined,
      instanceLabel,
      host: "127.0.0.1",
      port: 0,
      store,
      onEnvelope: (envelope, connection) => {
        connection.sendEnvelope({
          id: "response-transfer",
          kind: "response",
          requestId: envelope.id,
          protocolVersion: 1,
          sourceInstanceId: "gateway_one",
          targetInstanceId: connection.peerId,
          createdAt: 2_000,
          // This was invisible to the former 512 KiB threshold.
          result: { privatePayload: "x".repeat(large ? 250_000 : 250) },
        });
      },
      onEnvelopeTransfer: (info) => gatewayTransfers.push(info),
    });
    const { url } = await server.start();

    const reply = new Promise<FederationProtocolEnvelope>((resolve) => {
      void connectFederationClient({
        url,
        noiseStatic: encrypted ? clientNoise : undefined,
        instanceLabel,
        gatewayNoisePublicKey: encrypted ? gatewayNoise.publicKeyRaw : undefined,
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        onEnvelope: resolve,
        onEnvelopeTransfer: (info) => clientTransfers.push(info),
      }).then((client) => {
        instanceLabel.mockClear();
        client.sendEnvelope({
          id: "request-transfer",
          kind: "request",
          method,
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        });
      });
    });
    await expect(reply).resolves.toMatchObject({
      kind: "response",
      requestId: "request-transfer",
    });

    const history = snapshotFederationTrafficHistory().trim().split("\n");
    const recent = history.slice(beforeHistory).map((line) => JSON.parse(line));
    expect(recent.filter((record) => record.requestId === "request-transfer")).toHaveLength(4);
    expect(recent.filter((record) => record.envelopeKind === "response")).toEqual(expect.arrayContaining([
      expect.objectContaining({ method, direction: "sent", peerId: "client_one" }),
      expect.objectContaining({ method, direction: "received", peerId: "gateway_one" }),
    ]));
    expect(recent.filter((record) => record.envelopeKind === "request").map((record) => record.direction).sort()).toEqual(["received", "sent"]);
    expect(history.join("\n")).not.toContain("privatePayload");
    expect(JSON.stringify(recent)).not.toContain("InstanceLabel");
    expect(JSON.stringify(recent)).not.toContain("peerLabel");
    expect(recent.filter((record) => record.requestId === "request-transfer").every((record) =>
      record.sourceInstanceId && record.targetInstanceId && record.peerId)).toBe(true);
    if (!capture && !large) expect(instanceLabel).not.toHaveBeenCalled();

    // Envelope frames only — the auth exchange fires no taps, so one
    // round-trip is exactly two events per side.
    expect(gatewayTransfers).toHaveLength(2);
    expect(clientTransfers).toHaveLength(2);
    const [gatewayReceived, gatewaySent] = gatewayTransfers;
    const [clientSent, clientReceived] = clientTransfers;
    for (const message of capture || large ? [`${prefix} queued for send`, `${prefix} received`] : []) {
      expect(transportLog.info).toHaveBeenCalledWith(message, expect.objectContaining({
        envelopeKind: "response",
        requestId: "request-transfer",
        method: "thread.list",
        sourceInstanceId: "gateway_one",
        sourceInstanceLabel: "Gateway",
        targetInstanceId: "client_one",
        targetInstanceLabel: "Client",
      }));
    }
    const largeLogs = transportLog.info.mock.calls.filter(([message, fields]) =>
      message.startsWith(prefix) && fields?.envelopeKind === "response");
    if (capture) {
      const requestLogs = transportLog.info.mock.calls.filter(([message, fields]) =>
        message.startsWith(prefix) && fields?.envelopeKind === "request");
      expect(requestLogs).toHaveLength(2);
      expect(clientReceived!.byteCount).toBeLessThan(200_000);
      expect(JSON.stringify(transportLog.info.mock.calls)).not.toContain("privatePayload");
    }
    expect(largeLogs).toHaveLength(capture || large ? 2 : 0);
    if (capture || large) {
      expect(largeLogs[0][1]).toMatchObject({ peerId: "client_one", peerLabel: "Client" });
      expect(largeLogs[1][1]).toMatchObject({ peerId: "gateway_one", peerLabel: "Gateway" });
    }
    expect(JSON.stringify(largeLogs)).not.toContain("privatePayload");
    expect(JSON.stringify(largeLogs)).not.toContain("maxFrameBytes");
    expect(gatewayReceived).toMatchObject({
      peerId: "client_one",
      direction: "received",
    });
    expect(gatewaySent).toMatchObject({
      peerId: "client_one",
      direction: "sent",
    });
    expect(clientSent.direction).toBe("sent");
    expect(clientReceived.direction).toBe("received");
    // Both ends count the same wire frames, so the figures agree — the
    // property that makes a local ledger a truthful transfer monitor.
    expect(gatewayReceived.byteCount).toBe(clientSent.byteCount);
    expect(clientReceived.byteCount).toBe(gatewaySent.byteCount);
    expect(clientSent.byteCount).toBeGreaterThan(0);
    expect(gatewaySent.byteCount).toBeGreaterThan(0);
    for (const transfer of [...gatewayTransfers, ...clientTransfers]) {
      expect(transfer.dataByteCount).toBe(Buffer.byteLength(JSON.stringify({
        kind: "envelope", envelope: transfer.envelope,
      }), "utf8"));
      expect(transfer.byteCount).toBe(transfer.dataByteCount + (encrypted ? 16 : 0));
    }
  });

  it("evicts a duplicated peer id with close code 4001 and audits the replacement", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    let firstClose: { code: number; reason: string } | undefined;
    let resolveFirstClosed: (() => void) | undefined;
    const firstClosed = new Promise<void>((resolve) => {
      resolveFirstClosed = resolve;
    });
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-replace",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
    });
    const { url } = await server.start();

    await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      inviteToken: invite.token,
      label: "Clone A",
      role: "client",
      onClose: (info) => {
        firstClose = info;
        resolveFirstClosed?.();
      },
    });

    // A second process presenting the same instance id + pinned key (a
    // cloned profile state.db) authenticates and evicts the first.
    const second = await connectFederationClient({
      url,
      mode: "reconnect",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      label: "Clone B",
      role: "client",
    });

    await firstClosed;
    // The evicted side can tell this apart from a network drop.
    expect(firstClose).toMatchObject({
      code: 4001,
      reason: "replaced_by_new_session",
    });

    // Newest-first audit trail: the old session's "replaced" eviction is
    // recorded before (i.e. listed after) the new session's "connected",
    // and the evicted socket's close adds no duplicate disconnected row.
    expect(store.listAudit({ peerId: "client_one" })).toMatchObject([
      { kind: "connected", detail: "reconnect" },
      { kind: "disconnected", detail: "replaced" },
      { kind: "connect_attempt", detail: "reconnect" },
      { kind: "connected", detail: "enroll" },
      { kind: "connect_attempt", detail: "enroll" },
    ]);
    second.close();
  });

  it("ignores capability names from newer builds instead of failing the handshake", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-future-capability",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
    });
    const { url } = await server.start();

    // Simulate a client from a future release advertising a capability
    // this build has never heard of. The signed proof covers the raw
    // list, so the handshake must succeed and the unknown name must be
    // dropped from the granted set and the stored peer row.
    const futureCapabilities = [
      "thread_navigation",
      "capability_from_the_future",
    ] as unknown as import("@pwragent/shared/contracts/federation").FederationCapability[];
    const client = await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_future",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: futureCapabilities,
      inviteToken: invite.token,
      label: "Future Client",
      role: "client",
    });

    expect(client.capabilities).toEqual(["thread_navigation"]);
    // Paging is negotiated independently of persisted authorization grants.
    expect(client.peerDirectoryPaging).toBe(true);
    expect(client.navigationQueryProtocol).toBe(2);
    expect(store.getPeer("client_future")).toMatchObject({
      status: "connected",
      capabilities: ["thread_navigation"],
    });
    client.close();
  });

  it("rejects websocket clients that cannot prove an enrolled identity", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
    });
    const { url } = await server.start();

    await expect(
      connectFederationClient({
        url,
        mode: "reconnect",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
      }),
    ).rejects.toThrow("unknown_peer");
    expect(store.listAudit({ peerId: "client_one" })).toMatchObject([
      {
        kind: "rejected",
        detail: "unknown_peer",
      },
      {
        kind: "connect_attempt",
        detail: "reconnect",
      },
    ]);
  });

  it("runs an encrypted, channel-bound handshake and carries envelopes (Noise mode)", async () => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-encrypted",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received = new Promise<FederationProtocolEnvelope>((resolve) => {
      server = new FederationGatewayWebSocketServer({
        gatewayInstanceId: "gateway_one",
        gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        host: "127.0.0.1",
        port: 0,
        store,
        noiseStatic: gatewayNoise,
        onEnvelope: (envelope, connection) => {
          connection.sendEnvelope({
            id: "response-1",
            kind: "response",
            requestId: envelope.id,
            protocolVersion: 1,
            sourceInstanceId: "gateway_one",
            targetInstanceId: connection.peerId,
            createdAt: 2_000,
            result: { ok: true },
          });
          resolve(envelope);
        },
      });
    });
    const { url } = await server!.start();

    const reply = new Promise<FederationProtocolEnvelope>((resolve) => {
      void connectFederationClient({
        url,
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        noiseStatic: clientNoise,
        gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
        onEnvelope: resolve,
      }).then((client) => {
        client.sendEnvelope({
          id: "request-1",
          kind: "request",
          method: "thread.list",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        });
      });
    });

    await expect(received).resolves.toMatchObject({ id: "request-1", kind: "request" });
    await expect(reply).resolves.toMatchObject({
      kind: "response",
      requestId: "request-1",
      result: { ok: true },
    });
    expect(store.getPeer("client_one")).toMatchObject({
      status: "connected",
      pinnedPublicKeyPem: clientKeyPair.publicKeyPem,
    });
  });

  it.each([
    { gatewayCompression: true, clientCompression: true },
    { gatewayCompression: false, clientCompression: true },
    { gatewayCompression: true, clientCompression: false },
  ])("negotiates compression through Noise: %j", async ({ gatewayCompression, clientCompression }) => {
    const compressionEnabled = gatewayCompression && clientCompression;
    const maxFrameBytes = compressionEnabled ? 16 * 1024 : 1024 * 1024;
    const transcript = "repetitive tool output line\n".repeat(12_000);
    expect(Buffer.byteLength(transcript)).toBeGreaterThan(16 * 1024);
    const gatewayTransfers: Array<{
      peerId: string;
      direction: "sent" | "received";
      byteCount: number;
    }> = [];
    const clientTransfers: Array<{
      direction: "sent" | "received";
      byteCount: number;
    }> = [];

    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    let resolveReceived: ((envelope: FederationProtocolEnvelope) => void) | undefined;
    const received = new Promise<FederationProtocolEnvelope>((resolve) => {
      resolveReceived = resolve;
    });
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-compressed",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      noiseStatic: gatewayNoise,
      maxFrameBytes,
      compressionEnabled: gatewayCompression,
      onEnvelopeTransfer: (info) => gatewayTransfers.push(info),
      onEnvelope: (envelope, connection) => {
        resolveReceived?.(envelope);
        connection.sendEnvelope({
          id: "large-response",
          kind: "response",
          requestId: envelope.id,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: "gateway_one",
          targetInstanceId: connection.peerId,
          createdAt: 2_000,
          result: { transcript },
        });
      },
    });
    const { url } = await server.start();

    const reply = new Promise<FederationProtocolEnvelope>((resolve) => {
      void connectFederationClient({
        url,
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: clientCompression
          ? ["remote_window", "transport_brotli"]
          : ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        noiseStatic: clientNoise,
        gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
        maxFrameBytes,
        onEnvelope: resolve,
        onEnvelopeTransfer: (info) => clientTransfers.push(info),
      }).then((client) => {
        expect(client.capabilities.includes("transport_brotli")).toBe(compressionEnabled);
        client.sendEnvelope({
          id: "large-request",
          kind: "request",
          method: "thread.read",
          params: { transcript },
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        });
      });
    });

    await expect(received).resolves.toMatchObject({
      kind: "request",
      params: { transcript },
    });
    await expect(reply).resolves.toMatchObject({
      kind: "response",
      requestId: "large-request",
      result: { transcript },
    });
    const [gatewayReceived, gatewaySent] = gatewayTransfers;
    const [clientSent, clientReceived] = clientTransfers;
    expect(gatewayReceived.byteCount).toBe(clientSent.byteCount);
    expect(clientReceived.byteCount).toBe(gatewaySent.byteCount);
    expect(clientSent.byteCount).toBeLessThan(maxFrameBytes);
    expect(gatewaySent.byteCount).toBeLessThan(maxFrameBytes);
    if (!compressionEnabled) {
      expect(clientSent.byteCount).toBeGreaterThan(Buffer.byteLength(transcript));
      expect(gatewaySent.byteCount).toBeGreaterThan(Buffer.byteLength(transcript));
    }
  });

  it("carries the encrypted channel over an externally created outer socket", async () => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-outer-socket",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received = new Promise<FederationProtocolEnvelope>((resolve) => {
      server = new FederationGatewayWebSocketServer({
        gatewayInstanceId: "gateway_one",
        gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        host: "127.0.0.1",
        port: 0,
        store,
        noiseStatic: gatewayNoise,
        onEnvelope: (envelope, connection) => {
          connection.sendEnvelope({
            id: "response-1",
            kind: "response",
            requestId: envelope.id,
            protocolVersion: 1,
            sourceInstanceId: "gateway_one",
            targetInstanceId: connection.peerId,
            createdAt: 2_000,
            result: { ok: true },
          });
          resolve(envelope);
        },
      });
    });
    const { port } = await server!.start();

    // Stands in for an SSH stdio forward: the client never dials TCP itself;
    // the upgrade and every Noise frame ride the supplied stream.
    let outerSockets = 0;
    const reply = new Promise<FederationProtocolEnvelope>((resolve) => {
      void connectFederationClient({
        url: `ws://127.0.0.1:${port}`,
        createSocket: () => {
          outerSockets += 1;
          return net.connect(port, "127.0.0.1");
        },
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        noiseStatic: clientNoise,
        gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
        onEnvelope: resolve,
      }).then((client) => {
        client.sendEnvelope({
          id: "request-1",
          kind: "request",
          method: "thread.list",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        });
      });
    });

    await expect(received).resolves.toMatchObject({ id: "request-1", kind: "request" });
    await expect(reply).resolves.toMatchObject({
      kind: "response",
      requestId: "request-1",
      result: { ok: true },
    });
    expect(outerSockets).toBe(1);
    expect(store.getPeer("client_one")).toMatchObject({
      status: "connected",
      pinnedPublicKeyPem: clientKeyPair.publicKeyPem,
    });
  });

  it("fails the connect when a peer upgrades and then goes silent", async () => {
    // Without a deadline this parks forever: the upgrade succeeds, so neither
    // "open" nor "close" nor "error" ever fires, and the reader waits on a
    // frame that never arrives. That stalled the whole endpoint walk and the
    // reconnect loop, and wedged Settings saves behind restart().
    rawServer = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    rawServer.on("connection", () => {
      // Accept the upgrade and deliberately send nothing.
    });
    await new Promise<void>((resolve) => rawServer!.once("listening", resolve));
    const address = rawServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const clientKeyPair = generateFederationIdentityKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();

    const started = Date.now();
    await expect(
      connectFederationClient({
        url: `ws://127.0.0.1:${port}`,
        connectTimeoutMs: 250,
        mode: "reconnect",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        noiseStatic: clientNoise,
        gatewayNoisePublicKey: generateNoiseStaticKeyPair().publicKeyRaw,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("advertises the required Noise transport version before the handshake", async () => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      noiseStatic: gatewayNoise,
    });
    const { url } = await server.start();
    const socket = new WebSocket(url);
    const reader = new TestSocketReader(socket);
    await waitForSocketOpen(socket);

    expect(JSON.parse((await reader.next()).toString("utf8"))).toEqual({
      kind: "transport.hello",
      transportVersion: FEDERATION_TRANSPORT_VERSION,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      encryption: "noise_ik_25519_aesgcm_sha256",
    });
    socket.close();
  });

  it("rejects a legacy gateway before starting the Noise handshake", async () => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    rawServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    rawServer.on("connection", (socket) => {
      socket.send(JSON.stringify({
        kind: "auth.challenge",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        nonce: "legacy-challenge",
        signatureBase64: "legacy-signature",
      }));
    });
    const url = await websocketServerUrl(rawServer);

    await expect(connectFederationClient({
      url,
      mode: "reconnect",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      noiseStatic: clientNoise,
      gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
    })).rejects.toThrow(
      `Federation gateway does not support required Noise transport version ${FEDERATION_TRANSPORT_VERSION}.`,
    );
  });

  // The later runs arrive the way cloudflared and tailscaled deliver a
  // proxied client: over loopback, with the connector's request headers on
  // the upgrade. A Funnel request carries no Tailscale identity headers.
  it.each([
    { path: "direct", headers: undefined, marked: {} },
    {
      path: "through a Cloudflare tunnel",
      headers: { "cf-ray": "8c1f0000aaaa-SJC", "cf-connecting-ip": "203.0.113.7" },
      marked: { via: "cloudflare-tunnel", reportedClientAddress: "203.0.113.7" },
    },
    {
      path: "through Tailscale Funnel",
      headers: { "tailscale-funnel-request": "?1" },
      marked: { via: "tailscale-funnel" },
    },
    {
      path: "through Tailscale Serve",
      headers: { "tailscale-user-login": "operator@example.com" },
      marked: { via: "tailscale-serve" },
    },
  ])("closes an established session after encrypted frame authentication fails ($path)", async ({ headers, marked }) => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-tampered-frame",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    let resolveConnected: (() => void) | undefined;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let resolveDisconnected: (() => void) | undefined;
    const disconnected = new Promise<void>((resolve) => {
      resolveDisconnected = resolve;
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      noiseStatic: gatewayNoise,
      onConnection: (connection) => {
        expect(connection.peerDirectoryPaging).toBe(false);
        expect(connection.navigationQueryProtocol).toBeUndefined();
        resolveConnected?.();
      },
      onDisconnect: () => resolveDisconnected?.(),
    });
    const { url } = await server.start();
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    const reader = new TestSocketReader(socket);
    await waitForSocketOpen(socket);
    await reader.next();

    const handshake = new NoiseIKHandshake({
      role: "initiator",
      localStatic: clientNoise,
      remoteStaticPublicKey: gatewayNoise.publicKeyRaw,
    });
    socket.send(handshake.writeMessage1());
    handshake.readMessage2(await reader.next());
    const transport = handshake.split();
    const challenge = JSON.parse(
      transport.decrypt(await reader.next()).toString("utf8"),
    ) as {
      nonce: string;
    };
    const capabilities = ["remote_window"] as const;
    socket.send(transport.encrypt(Buffer.from(JSON.stringify({
      kind: "auth",
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      peerInstanceId: "client_one",
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      nonce: challenge.nonce,
      capabilities,
      signatureBase64: signFederationMessage({
        privateKeyPem: clientKeyPair.privateKeyPem,
        message: buildFederationProofMessage({
          purpose: "enroll",
          gatewayInstanceId: "gateway_one",
          peerInstanceId: "client_one",
          publicKeyPem: clientKeyPair.publicKeyPem,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          nonce: challenge.nonce,
          capabilities,
          channelBinding: transport.handshakeHash.toString("base64"),
        }),
      }),
      inviteToken: invite.token,
      publicKeyPem: clientKeyPair.publicKeyPem,
      label: "Client",
      role: "client",
    }), "utf8")));
    const accepted = JSON.parse(
      transport.decrypt(await reader.next()).toString("utf8"),
    ) as { kind: string };
    expect(accepted.kind).toBe("auth.accepted");
    await connected;
    expect(server.activeConnectionCount()).toBe(1);
    expect(server.activeConnections()).toEqual([{
      peerId: "client_one",
      direction: "incoming",
      remoteAddress: expect.stringMatching(/^127\.0\.0\.1:\d+$/),
      localAddress: new URL(url).host,
      ...marked,
    }]);


    const socketClosed = new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
    });
    socket.send(Buffer.alloc(32, 0xa5));

    await socketClosed;
    await disconnected;
    expect(server.activeConnectionCount()).toBe(0);
    expect(server.activeConnections()).toEqual([]);
    expect(server.closePeer("client_one")).toBe(false);
    expect(store.listAudit({ peerId: "client_one" })[0]).toMatchObject({
      kind: "disconnected",
      detail: "transport_closed",
    });
  });

  it("fails when the client pins the wrong gateway Noise key (wrong machine / MITM)", async () => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const attackerNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-wrong-gateway",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      noiseStatic: gatewayNoise,
    });
    const { url } = await server.start();

    await expect(
      connectFederationClient({
        url,
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        peerInstanceId: "client_one",
        privateKeyPem: clientKeyPair.privateKeyPem,
        publicKeyPem: clientKeyPair.publicKeyPem,
        capabilities: ["remote_window"],
        inviteToken: invite.token,
        label: "Client",
        role: "client",
        noiseStatic: clientNoise,
        // Pin the WRONG (attacker) gateway key — the handshake must fail.
        gatewayNoisePublicKey: attackerNoise.publicKeyRaw,
      }),
    ).rejects.toThrow();
    expect(store.getPeer("client_one")).toBeUndefined();
  });

  it("rejects auth proofs signed with a client-selected nonce", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-stale-nonce",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
    });
    const { url } = await server.start();
    const socket = new WebSocket(url);
    const challenge = nextSocketMessage(socket);
    await waitForSocketOpen(socket);
    await expect(challenge).resolves.toMatchObject({
      kind: "auth.challenge",
      gatewayInstanceId: "gateway_one",
    });

    const nonce = "nonce:client-selected";
    socket.send(
      JSON.stringify({
        kind: "auth",
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        peerInstanceId: "client_one",
        protocolVersion: 1,
        nonce,
        capabilities: ["remote_window"],
        signatureBase64: signFederationMessage({
          privateKeyPem: clientKeyPair.privateKeyPem,
          message: buildFederationProofMessage({
            purpose: "enroll",
            gatewayInstanceId: "gateway_one",
            peerInstanceId: "client_one",
            publicKeyPem: clientKeyPair.publicKeyPem,
            protocolVersion: 1,
            nonce,
            capabilities: ["remote_window"],
          }),
        }),
        inviteToken: invite.token,
        publicKeyPem: clientKeyPair.publicKeyPem,
        label: "Client",
        role: "client",
      }),
    );

    await expect(nextSocketMessage(socket)).resolves.toMatchObject({
      kind: "auth.rejected",
      failure: { code: "policy_denied" },
    });
    socket.close();
    expect(store.getPeer("client_one")).toBeUndefined();
  });

  it("rejects an auth challenge not signed by the pinned gateway", async () => {
    const attackerKeyPair = generateFederationIdentityKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const nonce = "challenge:forged";
    rawServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    rawServer.on("connection", (socket) => {
      socket.send(JSON.stringify({
        kind: "auth.challenge",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        protocolVersion: 1,
        nonce,
        signatureBase64: signFederationMessage({
          privateKeyPem: attackerKeyPair.privateKeyPem,
          message: buildFederationGatewayChallengeMessage({
            gatewayInstanceId: "gateway_one",
            gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
            protocolVersion: 1,
            nonce,
          }),
        }),
      }));
    });
    const url = await websocketServerUrl(rawServer);

    await expect(connectFederationClient({
      url,
      mode: "reconnect",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
    })).rejects.toThrow("Invalid federation auth challenge signature");
  });

  it("rejects an auth acceptance not signed by the pinned gateway", async () => {
    const attackerKeyPair = generateFederationIdentityKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const nonce = "challenge:trusted";
    rawServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    rawServer.on("connection", (socket) => {
      socket.send(JSON.stringify({
        kind: "auth.challenge",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        protocolVersion: 1,
        nonce,
        signatureBase64: signFederationMessage({
          privateKeyPem: gatewayKeyPair.privateKeyPem,
          message: buildFederationGatewayChallengeMessage({
            gatewayInstanceId: "gateway_one",
            gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
            protocolVersion: 1,
            nonce,
          }),
        }),
      }));
      socket.once("message", () => {
        const sessionId = "federation-session:forged";
        const capabilities = ["remote_window"] as const;
        socket.send(JSON.stringify({
          kind: "auth.accepted",
          gatewayInstanceId: "gateway_one",
          sessionId,
          protocolVersion: 1,
          nonce,
          capabilities,
          signatureBase64: signFederationMessage({
            privateKeyPem: attackerKeyPair.privateKeyPem,
            message: buildFederationGatewayAcceptedMessage({
              gatewayInstanceId: "gateway_one",
              peerInstanceId: "client_one",
              sessionId,
              protocolVersion: 1,
              nonce,
              capabilities,
            }),
          }),
        }));
      });
    });
    const url = await websocketServerUrl(rawServer);

    await expect(connectFederationClient({
      url,
      mode: "reconnect",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
    })).rejects.toThrow("Invalid federation auth acceptance signature");
  });
});

describe("federation transport liveness", () => {
  it.each([false, true])("terminates an authenticated peer whose link stops answering keepalive probes (expire before close: %s)", async (expireBeforeClose) => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-keepalive",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const registry = new FederationSessionRegistry();
    const disconnected = Promise.withResolvers<FederationGatewayConnection>();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      sessions: registry,
      keepaliveIntervalMs: 50,
      // Keep the auth deadline out of the way: this test is about the
      // post-auth keepalive, not the pre-auth deadline.
      authTimeoutMs: 60_000,
      onDisconnect: disconnected.resolve,
    });
    const { url } = await server.start();
    const socket = new WebSocket(url);
    const challengePromise = nextSocketMessage(socket);
    await waitForSocketOpen(socket);
    const challenge = (await challengePromise) as { nonce: string };
    socket.send(
      JSON.stringify({
        kind: "auth",
        mode: "enroll",
        gatewayInstanceId: "gateway_one",
        peerInstanceId: "client_one",
        protocolVersion: 1,
        nonce: challenge.nonce,
        capabilities: ["remote_window"],
        signatureBase64: signFederationMessage({
          privateKeyPem: clientKeyPair.privateKeyPem,
          message: buildFederationProofMessage({
            purpose: "enroll",
            gatewayInstanceId: "gateway_one",
            peerInstanceId: "client_one",
            publicKeyPem: clientKeyPair.publicKeyPem,
            protocolVersion: 1,
            nonce: challenge.nonce,
            capabilities: ["remote_window"],
          }),
        }),
        inviteToken: invite.token,
        publicKeyPem: clientKeyPair.publicKeyPem,
        label: "Client",
        role: "client",
      }),
    );
    await expect(nextSocketMessage(socket)).resolves.toMatchObject({
      kind: "auth.accepted",
    });
    const session = registry.listActiveSessions()[0];
    expect(session).toBeDefined();

    // Simulate a silently dead link: stop reading, so the gateway's pings
    // are never processed and no pong ever goes back. No FIN, no RST —
    // exactly the failure mode keepalive exists for.
    try {
      (socket as unknown as { _socket: net.Socket })._socket.pause();
      // A delayed worker can expire the registry entry before the socket's
      // close callback. The first terminal reason remains authoritative.
      if (expireBeforeClose) {
        expect(registry.expireStaleSessions({
          now: session.lastHeartbeatAt + 200,
          heartbeatTimeoutMs: 200,
        })).toEqual([session]);
      }
      // Registry expiry alone cannot prove that the real socket closed.
      expect((await disconnected.promise).sessionId).toBe(session.sessionId);
      expect(registry.listActiveSessions()).toHaveLength(0);
      const closed = registry.getSession(session.sessionId);
      expect(closed).toMatchObject({ status: "closed" });
      expect(["transport_closed", "timeout"]).toContain(closed?.closeReason);
      if (expireBeforeClose) expect(closed?.closeReason).toBe("timeout");
    } finally {
      socket.terminate();
    }
  });

  it("terminates a socket that upgrades but never completes auth", async () => {
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      authTimeoutMs: 100,
      // Keepalive alone cannot catch this: a live-but-stalled peer answers
      // pings from the ws protocol layer forever. Park it out of the way so
      // this test isolates the auth deadline.
      keepaliveIntervalMs: 60_000,
    });
    const { url } = await server.start();
    const socket = new WebSocket(url);
    await waitForSocketOpen(socket);
    // Upgrade succeeded, challenge received; now say nothing.
    const closed = new Promise<boolean>((resolve) => {
      socket.once("close", () => resolve(true));
    });
    await expect(closed).resolves.toBe(true);
  });

  it("keeps an idle authenticated peer connected and counts pongs as heartbeats", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-idle",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const registry = new FederationSessionRegistry();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      sessions: registry,
      keepaliveIntervalMs: 40,
    });
    const { url } = await server.start();
    let closeCount = 0;
    const client = await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      inviteToken: invite.token,
      label: "Client",
      role: "client",
      keepaliveIntervalMs: 40,
      onClose: () => {
        closeCount += 1;
      },
    });
    const session = registry.listActiveSessions()[0];
    expect(session).toBeDefined();

    // Several keepalive cycles with zero envelopes: the session must stay
    // active and its heartbeat must advance on pongs alone, or the stale
    // sweep would reap every idle-but-healthy peer.
    await expect
      .poll(
        () =>
          registry.getSession(session.sessionId)?.lastHeartbeatAt ??
          session.connectedAt,
        { timeout: 5_000 },
      )
      .toBeGreaterThan(session.connectedAt);
    expect(registry.listActiveSessions()).toHaveLength(1);
    expect(closeCount).toBe(0);
    client.close();
  });

  it("closes the connection when a frame exceeds the payload ceiling", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-max-frame",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received: FederationProtocolEnvelope[] = [];
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      maxFrameBytes: 64 * 1024,
      onEnvelope: (envelope) => {
        received.push(envelope);
      },
    });
    const { url } = await server.start();
    let closeCount = 0;
    const client = await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      inviteToken: invite.token,
      label: "Client",
      role: "client",
      onClose: () => {
        closeCount += 1;
      },
    });
    const envelope = (payload: unknown): FederationProtocolEnvelope => ({
      id: "request-max-frame",
      kind: "request",
      method: "backend.listThreads",
      params: payload,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_000,
    });

    // Within the ceiling: delivered.
    client.sendEnvelope(envelope({ note: "small" }));
    await expect.poll(() => received.length, { timeout: 5_000 }).toBe(1);

    // Over the ceiling: the gateway drops the connection instead of
    // buffering a frame of the peer's choosing.
    client.sendEnvelope(envelope({ blob: "x".repeat(128 * 1024) }));
    await expect.poll(() => closeCount, { timeout: 5_000 }).toBe(1);
    expect(received).toHaveLength(1);
  });

  it.each([false, true])("rejects oversized client envelopes locally (compression: %s)", async (compressionEnabled) => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-client-send-limit",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    const received: FederationProtocolEnvelope[] = [];
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      noiseStatic: gatewayNoise,
      onEnvelope: (envelope) => received.push(envelope),
    });
    const { url } = await server.start();
    const client = await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: compressionEnabled ? ["remote_window", "transport_brotli"] : ["remote_window"],
      inviteToken: invite.token,
      label: "Client",
      role: "client",
      maxFrameBytes: 64 * 1024,
      maxDecodedFrameBytes: compressionEnabled ? 64 * 1024 : undefined,
      noiseStatic: clientNoise,
      gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
    });
    const envelope = (id: string, payload: unknown): FederationProtocolEnvelope => ({
      id,
      kind: "request",
      method: "backend.listThreads",
      params: payload,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_000,
    });

    expect(() => client.sendEnvelope(
      envelope("request-too-large", { blob: "x".repeat(128 * 1024) }),
    )).toThrow(/exceeds.*frame.*limit/i);
    await expect(client.sendEnvelopeWithBackpressure!(
      envelope("request-too-large-async", { blob: "x".repeat(128 * 1024) }),
    )).rejects.toThrow(/exceeds.*frame.*limit/i);
    client.sendEnvelope(envelope("request-small", { note: "small" }));
    await expect.poll(() => received.length, { timeout: 5_000 }).toBe(1);
    expect(received[0]?.id).toBe("request-small");
  });

  it.each([false, true])("rejects oversized gateway envelopes locally (compression: %s)", async (compressionEnabled) => {
    const gatewayNoise = generateNoiseStaticKeyPair();
    const clientNoise = generateNoiseStaticKeyPair();
    const clientKeyPair = generateFederationIdentityKeyPair();
    const invite = createFederationEnrollmentInvite({
      store,
      token: "invite-token-gateway-send-limit",
      gatewayInstanceId: "gateway_one",
      generatedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 60_000,
    });
    let gatewayConnection: FederationGatewayConnection | undefined;
    const received: FederationProtocolEnvelope[] = [];
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_one",
      gatewayPrivateKeyPem: gatewayKeyPair.privateKeyPem,
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store,
      maxFrameBytes: 64 * 1024,
      maxDecodedFrameBytes: compressionEnabled ? 64 * 1024 : undefined,
      noiseStatic: gatewayNoise,
      onConnection: (connection) => {
        gatewayConnection = connection;
      },
    });
    const { url } = await server.start();
    const _client = await connectFederationClient({
      url,
      mode: "enroll",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: compressionEnabled ? ["remote_window", "transport_brotli"] : ["remote_window"],
      inviteToken: invite.token,
      label: "Client",
      role: "client",
      noiseStatic: clientNoise,
      gatewayNoisePublicKey: gatewayNoise.publicKeyRaw,
      onEnvelope: (envelope) => received.push(envelope),
    });
    await expect.poll(() => gatewayConnection).toBeDefined();
    const envelope = (id: string, payload: unknown): FederationProtocolEnvelope => ({
      id,
      kind: "request",
      method: "backend.listThreads",
      params: payload,
      protocolVersion: 1,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 1_000,
    });

    expect(() => gatewayConnection?.sendEnvelope(
      envelope("request-too-large", { blob: "x".repeat(128 * 1024) }),
    )).toThrow(/exceeds.*frame.*limit/i);
    await expect(gatewayConnection!.sendEnvelopeWithBackpressure!(
      envelope("request-too-large-async", { blob: "x".repeat(128 * 1024) }),
    )).rejects.toThrow(/exceeds.*frame.*limit/i);
    gatewayConnection?.sendEnvelope(
      envelope("request-small", { note: "small" }),
    );
    await expect.poll(() => received.length, { timeout: 5_000 }).toBe(1);
    expect(received[0]?.id).toBe("request-small");
  });

  it("terminates the client side when a gateway stops answering keepalive probes", async () => {
    const clientKeyPair = generateFederationIdentityKeyPair();
    const nonce = "challenge:keepalive";
    // A protocol-correct but frozen gateway: it completes auth with real
    // signatures, then never answers pings (autoPong off) and never speaks
    // again — the client's own probes must detect the dead direction.
    rawServer = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      autoPong: false,
    });
    rawServer.on("connection", (socket) => {
      socket.send(JSON.stringify({
        kind: "auth.challenge",
        gatewayInstanceId: "gateway_one",
        gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
        protocolVersion: 1,
        nonce,
        signatureBase64: signFederationMessage({
          privateKeyPem: gatewayKeyPair.privateKeyPem,
          message: buildFederationGatewayChallengeMessage({
            gatewayInstanceId: "gateway_one",
            gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
            protocolVersion: 1,
            nonce,
          }),
        }),
      }));
      socket.once("message", () => {
        const sessionId = "federation-session:frozen";
        const capabilities = ["remote_window"] as const;
        socket.send(JSON.stringify({
          kind: "auth.accepted",
          gatewayInstanceId: "gateway_one",
          sessionId,
          protocolVersion: 1,
          nonce,
          capabilities,
          signatureBase64: signFederationMessage({
            privateKeyPem: gatewayKeyPair.privateKeyPem,
            message: buildFederationGatewayAcceptedMessage({
              gatewayInstanceId: "gateway_one",
              peerInstanceId: "client_one",
              sessionId,
              protocolVersion: 1,
              nonce,
              capabilities,
            }),
          }),
        }));
      });
    });
    const url = await websocketServerUrl(rawServer);

    let closeCount = 0;
    await connectFederationClient({
      url,
      mode: "reconnect",
      gatewayInstanceId: "gateway_one",
      gatewayPublicKeyPem: gatewayKeyPair.publicKeyPem,
      peerInstanceId: "client_one",
      privateKeyPem: clientKeyPair.privateKeyPem,
      publicKeyPem: clientKeyPair.publicKeyPem,
      capabilities: ["remote_window"],
      keepaliveIntervalMs: 50,
      onClose: () => {
        closeCount += 1;
      },
    });
    await expect.poll(() => closeCount, { timeout: 5_000 }).toBe(1);
  });

  it("expires only stale active sessions from the registry", () => {
    const registry = new FederationSessionRegistry();
    registry.openSession({
      sessionId: "session-stale",
      peerId: "peer_stale",
      connectedAt: 1_000,
      capabilities: [],
    });
    registry.openSession({
      sessionId: "session-live",
      peerId: "peer_live",
      connectedAt: 1_000,
      capabilities: [],
    });
    registry.heartbeat("session-live", 10_000);

    const expired = registry.expireStaleSessions({
      now: 10_500,
      heartbeatTimeoutMs: 5_000,
    });

    expect(expired.map((session) => session.sessionId)).toEqual([
      "session-stale",
    ]);
    expect(registry.getSession("session-stale")).toMatchObject({
      status: "closed",
      closeReason: "timeout",
    });
    expect(registry.getSession("session-live")?.status).toBe("active");
  });
});

describe("federation send backpressure", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for the WebSocket buffer to drain below the high-water mark", async () => {
    const socket = {
      bufferedAmount: FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES + 1,
      readyState: WebSocket.OPEN,
    };
    let resolved = false;
    const waiting = waitForFederationSendCapacity(socket).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    socket.bufferedAmount = FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES;
    await vi.advanceTimersByTimeAsync(5);
    await waiting;
    expect(resolved).toBe(true);
  });

  it("waits for the raw socket to drain instead of polling", async () => {
    const raw = new EventEmitter();
    const socket = {
      bufferedAmount: FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES + 1,
      readyState: WebSocket.OPEN,
      _socket: raw,
    };
    let resolved = false;
    const waiting = waitForFederationSendCapacity(socket).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(resolved).toBe(false);
    socket.bufferedAmount = 0;
    raw.emit("drain");
    await waiting;
    expect(resolved).toBe(true);
    expect(raw.listenerCount("drain")).toBe(0);
    expect(raw.listenerCount("close")).toBe(0);
  });

  it("shares one drain wait among every sender waiting on a socket", async () => {
    const raw = new EventEmitter();
    const socket = {
      bufferedAmount: FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES + 1,
      readyState: WebSocket.OPEN,
      _socket: raw,
    };
    // More waiters than EventEmitter's default listener limit.
    const waiting = Array.from({ length: 16 }, () => waitForFederationSendCapacity(socket));
    expect(raw.listenerCount("drain")).toBe(1);
    expect(raw.listenerCount("close")).toBe(1);
    socket.bufferedAmount = 0;
    raw.emit("drain");
    await Promise.all(waiting);
    expect(raw.listenerCount("drain")).toBe(0);
    expect(raw.listenerCount("close")).toBe(0);
  });

  it("polls instead of stalling 250ms when raw socket has writableNeedDrain === false", async () => {
    const raw = Object.assign(new EventEmitter(), { writableNeedDrain: false });
    const socket = {
      bufferedAmount: 512,
      readyState: WebSocket.OPEN,
      _socket: raw,
    };
    let resolved = false;
    const waiting = waitForFederationSendCapacity(socket, 0).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(raw.listenerCount("drain")).toBe(0);

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(5);
    await waiting;
    expect(resolved).toBe(true);
  });
});

/**
 * Congestion forgiveness on the keepalive watchdog, driven with a fake
 * socket: ws sends control frames in FIFO order, so a large data backlog (a
 * remote-PTY output burst on a slow link) parks our own ping behind it. A
 * missed pong while that backlog is demonstrably draining must not read as
 * death — but a stalled or empty queue must.
 */
describe("federation keepalive congestion forgiveness", () => {
  class FakeKeepaliveSocket implements FederationKeepaliveSocket {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    pings = 0;
    private pongListeners: (() => void)[] = [];

    ping(): void {
      this.pings += 1;
    }

    on(_event: "pong", listener: () => void): void {
      this.pongListeners.push(listener);
    }

    once(_event: "close", _listener: () => void): void {
      // The fake never closes; dispose() is exercised via onDead.
    }

    emitPong(): void {
      for (const listener of this.pongListeners) {
        listener();
      }
    }
  }

  function createHarness() {
    const socket = new FakeKeepaliveSocket();
    let deadCount = 0;
    const keepalive = new FederationSocketKeepalive(socket, {
      intervalMs: 1_000,
      onDead: () => {
        deadCount += 1;
      },
    });
    return { socket, keepalive, isDead: () => deadCount > 0 };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("declares death after a missed pong with an empty send queue", () => {
    const { socket, isDead } = createHarness();
    vi.advanceTimersByTime(1_000);
    expect(socket.pings).toBe(1);
    expect(isDead()).toBe(false);
    // No pong, nothing queued: the probe reached the wire and went
    // unanswered.
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(true);
  });

  it("forgives missed pongs while the send queue is draining, then recovers on pong", () => {
    const { socket, keepalive, isDead } = createHarness();
    // A burst is queued ahead of the probe.
    socket.bufferedAmount = 1_000_000;
    vi.advanceTimersByTime(1_000);
    expect(socket.pings).toBe(1);

    // Slow link: bytes keep moving every interval, pong still stuck behind
    // the backlog. Each draining tick is forgiven.
    for (const remaining of [800_000, 500_000, 200_000]) {
      socket.bufferedAmount = remaining;
      vi.advanceTimersByTime(1_000);
      expect(isDead()).toBe(false);
    }

    // Backlog flushed, probe finally delivered, pong comes back: alive.
    socket.bufferedAmount = 0;
    socket.emitPong();
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(false);
    expect(socket.pings).toBeGreaterThanOrEqual(2);
    keepalive.dispose();
  });

  it("declares death when the queue stalls without draining", () => {
    const { socket, isDead } = createHarness();
    socket.bufferedAmount = 1_000_000;
    vi.advanceTimersByTime(1_000);
    expect(socket.pings).toBe(1);
    // Identical backlog a full interval later: not one byte moved. A dead
    // link with a queued burst looks exactly like this once the kernel
    // buffer fills — forgiving it would reintroduce the forever-orphan.
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(true);
  });

  it("grants one interval for the pong after the queue fully drains, then declares death", () => {
    const { socket, isDead } = createHarness();
    socket.bufferedAmount = 500_000;
    vi.advanceTimersByTime(1_000);
    // Draining tick: forgiven.
    socket.bufferedAmount = 100_000;
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(false);
    // The burst ended, so the probe was the LAST frame out — delivered the
    // instant the queue hit zero, pong one RTT behind. The drain-to-zero
    // tick showed maximal progress and must be forgiven, or a slow link
    // gets killed at the finish line of every burst-then-quiet command.
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(false);
    // A further full interval of silence with an empty queue: dead.
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(true);
  });

  it("recovers when the pong lands inside the post-drain interval", () => {
    const { socket, keepalive, isDead } = createHarness();
    socket.bufferedAmount = 500_000;
    vi.advanceTimersByTime(1_000);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(false);
    // The RTT-delayed pong arrives before the next tick: alive, probing
    // resumes normally.
    socket.emitPong();
    vi.advanceTimersByTime(1_000);
    expect(isDead()).toBe(false);
    expect(socket.pings).toBeGreaterThanOrEqual(2);
    keepalive.dispose();
  });
});

async function websocketServerUrl(wsServer: WebSocketServer): Promise<string> {
  if (!wsServer.address()) {
    await new Promise<void>((resolve) => wsServer.once("listening", () => resolve()));
  }
  const address = wsServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected websocket server to listen on a TCP port");
  }
  return `ws://127.0.0.1:${address.port}`;
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
}

function nextSocketMessage(socket: WebSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    socket.once("message", (raw) => {
      try {
        resolve(JSON.parse(raw.toString()));
      } catch (error) {
        reject(error);
      }
    });
    socket.once("error", reject);
  });
}

class TestSocketReader {
  private readonly queue: Buffer[] = [];
  private pending?: {
    resolve: (frame: Buffer) => void;
    reject: (error: Error) => void;
  };
  private failure?: Error;

  constructor(socket: WebSocket) {
    socket.on("message", (raw) => this.push(rawDataToBuffer(raw)));
    socket.once("close", () => this.fail(new Error("WebSocket closed")));
    socket.once("error", (error) =>
      this.fail(error instanceof Error ? error : new Error(String(error))),
    );
  }

  next(): Promise<Buffer> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }

  private push(frame: Buffer): void {
    if (this.pending) {
      const { resolve } = this.pending;
      this.pending = undefined;
      resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    if (this.pending) {
      const { reject } = this.pending;
      this.pending = undefined;
      reject(error);
    }
  }
}

function rawDataToBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw as ArrayBuffer);
}
