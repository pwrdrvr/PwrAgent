import WebSocket from "ws";
import { FederationGatewayWebSocketServer } from "../../federation-transport";
import { generateFederationIdentityKeyPair } from "../../federation-identity";
import { createRoutes } from "../gateway";
import { bindSocket, subprotocol } from "../ws-carrier";
import { createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { commitSas, newCode, pairingUri, parsePairingUri, startCpace } from "../../pwf3-crypto/index";
import { decodeCbor } from "../../pwf3/cbor";
import { pairingHttp } from "../pairing-http";
import { fields } from "../session";
import { unwrap } from "../mux";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 1n, name: id, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

function call(url: string, headers: Record<string, string> = {}, body?: Buffer) {
  return new Promise<{ status: number; bytes: Buffer }>((resolve, reject) => {
    const req = request(url, { headers, method: body ? "POST" : "GET" }, res => {
      const parts: Buffer[] = [];
      res.on("data", chunk => parts.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, bytes: Buffer.concat(parts) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function fixture() {
  const viewer = identity("viewer");
  const host = identity("host");
  const code = newCode();
  const enroll = vi.fn(async () => {});
  const hosts: string[] = [];
  let time = 0;
  const handler = pairingHttp(host, {
    hosts, name: host.name, ceiling: host.scopes, consumeCode: () => code,
    approve: async () => true, enroll,
  }, () => time);
  const server = createServer((req, res) => { void handler.handle(req, res); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  hosts.push("127.0.0.1:" + address.port);
  const url = "http://" + hosts[0] + "/v3/fed/pair/";
  async function post(path: string, bytes: Buffer) {
    return call(url + path, { "content-type": "application/cbor" }, bytes);
  }
  const uri = pairingUri({ peer: host.id, name: host.name, ep: "ws://" + hosts[0] + "/v3/fed/ws", code });
  return { viewer, host, uri, enroll, url, post, expire() { time = 60000; }, close() {
    handler.close();
    server.close();
    server.closeAllConnections();
  } };
}

async function response(res: Awaited<ReturnType<typeof call>>) {
  expect(res.status).toBe(200);
  const map = unwrap(decodeCbor(res.bytes));
  if (!(map instanceof Map)) throw new Error("Expected map");
  return map;
}

it("pairs once with CPace and checks both signatures", async () => {
  const f = await fixture();
  try {
    const v = f.viewer;
    const sid = randomBytes(16);
    const invite = parsePairingUri(f.uri);
    const endpoint = new URL("/v3/fed/pair/", invite.ep);
    endpoint.protocol = "http:";
    const info = await response(await call(endpoint.href + "info"));
    expect(info.get(3)).toBe(invite.peer);
    expect(info.get(4)).toBe(invite.name);
    const discovered = {
      id: invite.peer, name: invite.name, key: info.get(5), scopes: BigInt(info.get(6)),
    };
    const client = startCpace("viewer", v, invite.code, sid, discovered, v);
    const result = await response(await f.post("cpace", fields(v.id, v.key, v.name, v.scopes, client.share, sid)));
    const finish = client.exchange(result.get(2));
    finish.verify(result.get(3)).fill(0);
    const proof = fields(result.get(1), finish.signature);
    expect((await f.post("cpace", proof)).status).toBe(200);
    expect((await f.post("cpace", proof)).status).toBe(403);
    expect(f.enroll).toHaveBeenCalledOnce();
  } finally {
    f.close();
  }
});

it.each([false, true])("checks SAS expiry before enrollment, expired=%s", async expired => {
  const f = await fixture();
  try {
    const v = f.viewer;
    const client = commitSas(v);
    const result = await response(await f.post("sas", fields(v.id, v.key, v.name, v.scopes, client.commitment)));
    const { nonce } = client.reveal({ host: f.host, nonce: result.get(4) });
    if (expired) f.expire();
    expect((await f.post("sas", fields(result.get(1), nonce))).status).toBe(expired ? 403 : 200);
    expect(f.enroll).toHaveBeenCalledTimes(expired ? 0 : 1);
  } finally {
    f.close();
  }
});

it("rejects browser and forwarded requests and limits discovery", async () => {
  const f = await fixture();
  try {
    for (const header of ["origin", "x-forwarded-for"]) {
      expect((await call(f.url + "info", { [header]: "localhost" })).status).toBe(403);
    }
    for (let i = 0; i < 6; i++) expect((await call(f.url + "info")).status).toBe(i < 5 ? 200 : 403);
  } finally {
    f.close();
  }
});

it("shares the gateway port and requires v3 subprotocol and encrypted binary traffic", async () => {
  const host = identity("host");
  const viewer = identity("viewer");
  const hosts: string[] = [];
  const legacy = generateFederationIdentityKeyPair();
  const unsubscribe = vi.fn();
  const common = { scopes: 1n, features: 256n, profiles: new Map([[1, 1]]), now: () => performance.now() };
  let delivered!: (peer: string | undefined) => void;
  const received = new Promise<string | undefined>(resolve => { delivered = resolve; });
  const gateway = new FederationGatewayWebSocketServer({
    gatewayInstanceId: "gateway_one", host: "127.0.0.1", port: 0,
    gatewayPrivateKeyPem: legacy.privateKeyPem, gatewayPublicKeyPem: legacy.publicKeyPem,
    store: {
      upsertPeer: vi.fn(), getPeer: vi.fn(), createEnrollment: vi.fn(),
      findMatchingPendingEnrollment: vi.fn(), markEnrollmentUsed: vi.fn(), appendAudit: vi.fn(),
    },
    pwf3: () => createRoutes({
      ...common, identity: host, pins: () => [viewer], subscribePins: () => unsubscribe,
      pairing: {
        hosts, name: host.name, ceiling: 1n, consumeCode: newCode,
        approve: async () => false, enroll: vi.fn(),
      },
      handle: async (_, __, session) => { delivered(session.peer); },
    }),
  });
  try {
    const { port, url } = await gateway.start();
    hosts.push("127.0.0.1:" + port);
    expect((await call("http://" + hosts[0] + "/v3/fed/pair/info")).status).toBe(200);
    const endpoint = url + "/v3/fed/ws";
    const wrong = new WebSocket(endpoint);
    await expect(once(wrong, "open")).rejects.toThrow("426");
    const text = new WebSocket(endpoint, subprotocol);
    await once(text, "open");
    text.send("plaintext");
    expect((await once(text, "close"))[0]).toBe(1003);
    const socket = new WebSocket(endpoint, subprotocol);
    await once(socket, "open");
    bindSocket(socket, {
      ...common, identity: viewer, pins: () => [host], handle: vi.fn(),
      ready(session) { session.request(1, "collection.read", 5000, null, new AbortController().signal); },
    }, host);
    expect(await received).toBe(viewer.id);
  } finally {
    await gateway.stop();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});
