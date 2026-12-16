import { createServer } from "node:http";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { classifyFederationClientFailure } from "../../federation-redaction";
import { carrierUrl, dial } from "../client-dialer";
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
    features: 0n, profiles: new Map(), scopes: 8191n, now: Date.now,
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
    const result = dial({
      ...shared, identity: viewer, pin, pins: () => [pin], securePairing: false,
      endpoint: "ws://127.0.0.1:" + address.port,
    }, new AbortController().signal);
    if (status === 101) {
      const connection = await result;
      expect(connection?.session.peer).toBe("host");
      connection?.session.close();
      await connection?.closed;
    } else if (status === 404 || status === 426 || status === -2) await expect(result).resolves.toBeUndefined();
    else {
      const failure = await result.catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error && status !== -3) {
        expect(classifyFederationClientFailure(failure.message)).toBe(status >= 500 || status === -4 ? "transport" : "auth");
      }
    }
    expect(upgrades).toBe(1);
  } finally {
    routes.stop();
    server.close();
  }
});
