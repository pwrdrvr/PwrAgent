import tls from "node:tls";
import { createConnection } from "node:net";
import { getEventListeners } from "node:events";
import { FederationGatewayWebSocketServer } from "../../federation-transport";
import { createServer } from "node:http";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { classifyFederationClientFailure } from "../../federation-redaction";
import { carrierUrl, dial, Pwf3CarrierUnavailableError } from "../client-dialer";
import { createRoutes } from "../gateway";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

it("preserves the route and forbids cleartext for secure pairings", () => {
  expect(carrierUrl("https://example.com:8443/path", true).href).toBe("wss://example.com:8443/v3/fed/ws");
  expect(() => carrierUrl("ws://example.com", true)).toThrow();
  expect(carrierUrl("ws://remote.invalid", false).hostname).toBe("remote.invalid");
});

it.each([101, 404, 426, 401, 403, 500, 502, 503, -1, -2, -3, -4])("classifies upgrade %i and verifies the pinned server", async status => {
  const host = identity("host");
  const viewer = identity("viewer");
  const shared = {
    features: 256n, profiles: new Map(), scopes: 8191n, now: Date.now,
    subscribePins: () => () => {}, handle: async () => {},
  };
  const routes = createRoutes({
    ...shared, identity: host, pins: () => [viewer],
    pairing: {
      hosts: [], name: "host", ceiling: 0n, consumeCode: () => "", approve: async () => false, enroll: async () => {},
    },
  });
  const server = createServer();
  let upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    upgrades++;
    if (status === 101 || status === -1) routes.upgrade(request, socket, head);
    else if (status <= -2) {
      const key = request.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
        + (status === -4 ? "Sec-WebSocket-Protocol: pwragent-fed.v3\r\n" : "")
        + "Sec-WebSocket-Accept: " + (status === -3 ? "invalid" : accept) + "\r\n\r\n");
    } else socket.end("HTTP/1.1 " + status + " Refused\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    const pin = status === -1 ? identity("host") : host;
    const controller = new AbortController();
    const result = dial({
      ...shared, identity: viewer, pin, pins: () => [{ ...pin, scopes: 1n }],
      requestScopes: 9n, receiveScopes: 8191n, securePairing: false,
      endpoint: "ws://127.0.0.1:" + address.port,
    }, controller.signal);
    if (status === 101) {
      const connection = await result;
      expect(connection?.session.peer).toBe("host");
      try {
        expect(connection?.session.peerReceiveScopes).toBe(9n);
        expect(connection?.session.receiveScopes).toBe(1n);
      } finally { connection?.session.close(); }
      await connection?.closed;
    } else if (status === 404 || status === 426 || status === -2) await expect(result).resolves.toBeUndefined();
    else {
      const failure = await result.catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure instanceof Pwf3CarrierUnavailableError).toBe(status === -4);
      if (status === 401 || status === 403) expect(failure).toMatchObject({ statusCode: status });
      if (failure instanceof Error && status !== -3) {
        expect(classifyFederationClientFailure(failure.message)).toBe(status >= 500 || status === -4 ? "transport" : "auth");
      }
    }
    for (let i = 0; i < 50 && getEventListeners(controller.signal, "abort").length; i++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(upgrades).toBe(1);
  } finally {
    routes.stop();
    server.close();
  }
});

it("requires verified Cloudflare ingress and tears down only those carriers", async () => {
  const host = identity("host");
  const viewer = identity("viewer");
  const shared = {
    features: 256n, profiles: new Map(), scopes: 8191n, now: Date.now,
    subscribePins: () => () => {}, handle: async () => {},
  };
  const routes = createRoutes({
    ...shared, identity: host, pins: () => [viewer],
    pairing: {
      hosts: [], name: "host", ceiling: 0n, consumeCode: () => "", approve: async () => false, enroll: async () => {},
    },
  });
  const handle = vi.spyOn(routes, "handle").mockImplementation(async (_, response) => {
    response.writeHead(204).end();
  });
  let verify = (token: string) => Promise.resolve(token === "valid");
  const gateway = new FederationGatewayWebSocketServer({
    host: "127.0.0.1", port: 0, gatewayInstanceId: "host", gatewayPublicKeyPem: "", gatewayPrivateKeyPem: "",
    store: {} as never, pwf3: () => routes,
    verifyCloudflareAccessAssertion: ({ token }) => verify(token),
  });
  const { url, port } = await gateway.start();
  const controller = new AbortController();
  const options = { ...shared, endpoint: url, securePairing: false, identity: viewer, pins: () => [host], pin: host };
  const ingress = { "cf-ray": "edge", "cf-access-jwt-assertion": "valid" };
  const pair = async (headers: Record<string, string>) => {
    const response = await fetch(url.replace("ws:", "http:") + "/v3/fed/pair/info", { headers });
    await response.arrayBuffer();
    return response.status;
  };
  try {
    for (const headers of [{ "cf-ray": "edge" }, { ...ingress, "cf-access-jwt-assertion": "invalid" }]) {
      expect(await pair(headers)).toBe(404);
      await expect(dial({ ...options, headers }, controller.signal)).rejects.toMatchObject({ statusCode: 403 });
    }
    const validVerifier = verify;
    verify = async () => { throw new Error("private-error-marker"); };
    expect(await pair(ingress)).toBe(404);
    await expect(dial({ ...options, headers: ingress }, controller.signal)).rejects.toMatchObject({
      statusCode: 503, message: expect.stringContaining("Cloudflare"),
    });
    verify = validVerifier;
    expect(await pair(ingress)).toBe(204);
    expect(handle).toHaveBeenCalledOnce();
    const direct = await dial(options, controller.signal);
    const closed = vi.fn();
    void direct!.closed.then(closed);
    const edge = await dial({ ...options, headers: ingress }, controller.signal);
    const tunnel = await dial({
      ...options, endpoint: "ws://forward.invalid", securePairing: true,
      createSocket: () => createConnection(port, "127.0.0.1"),
    }, controller.signal);
    gateway.closeCloudflareConnections();
    await edge!.closed;
    expect(closed).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(2);
    let notify!: () => void;
    let finish!: (verified: boolean) => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    const verification = new Promise<boolean>(resolve => { finish = resolve; });
    verify = () => {
      notify();
      return verification;
    };
    const pending = dial({ ...options, headers: ingress }, controller.signal);
    await started;
    gateway.closeCloudflareConnections();
    finish(true);
    await expect(pending).rejects.toThrow();
    controller.abort();
    await Promise.all([direct!.closed, tunnel!.closed]);
  } finally {
    controller.abort();
    await gateway.stop();
  }
});

it("passes the mTLS identity to TLS and rejects a failed certificate handshake", async () => {
  const host = identity("host");
  const connect = vi.spyOn(tls, "connect").mockImplementation(() => {
    throw new Error("bad certificate");
  });
  try {
    await expect(dial({
      identity: identity("viewer"), endpoint: "wss://127.0.0.1", securePairing: true, pin: host, pins: () => [host],
      features: 256n, profiles: new Map(), scopes: 8191n, now: Date.now,
      subscribePins: () => () => {}, handle: async () => {},
      clientCertificate: "fixture-cert", clientPrivateKey: "fixture-key",
    }, new AbortController().signal)).rejects.toThrow("bad certificate");
    expect(connect.mock.calls[0][0]).toMatchObject({ cert: "fixture-cert", key: "fixture-key" });
  } finally {
    connect.mockRestore();
  }
});
