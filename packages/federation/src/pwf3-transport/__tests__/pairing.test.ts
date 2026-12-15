import { createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { commitSas, newCode, startCpace } from "../../pwf3-crypto/index";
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
  return { viewer, host, code, enroll, url, post, expire() { time = 60000; }, close() {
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
    const client = startCpace("viewer", v, f.code, sid, f.host, v);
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
