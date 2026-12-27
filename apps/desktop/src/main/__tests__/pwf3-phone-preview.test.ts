import { once } from "node:events";
import { createServer as createHttpServer, get as httpGet, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import fc from "fast-check";
import { Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { expect, it, onTestFinished, vi } from "vitest";
import { LinkPage, type NativePage } from "../../../../../apps/ios/links";
import { ReadError, tuple } from "../../../../../packages/federation/relay/viewer";
import { phoneGraph } from "./helpers/phone-graph";
import { thread } from "./helpers/connect-topology";

vi.mock("electron", () => ({}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
const cleanups: (() => unknown)[] = [];
async function listen(server: Server | ReturnType<typeof createHttpServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => { server.close(); if ("closeAllConnections" in server) server.closeAllConnections(); });
  return (server.address() as AddressInfo).port;
}

/** What Swift does: one loopback listener whose connections are numbered streams. */
async function page({ call, open }: { call: (params: ReturnType<typeof tuple>) => Promise<ReturnType<typeof tuple>>; open: (port: number) => Promise<number> }, port: number) {
  const link = await open(port);
  const sockets = new Map<number, Socket>();
  const failed = vi.fn((_error: unknown) => { for (const socket of sockets.values()) socket.destroy(); });
  let next = 0;
  const native: NativePage = {
    write: (stream, data) => new Promise((resolve, reject) => {
      const socket = sockets.get(stream);
      if (!socket) return reject(new Error("gone"));
      socket.write(data, (error) => error ? reject(error) : resolve(undefined));
    }),
    end: async (stream) => { sockets.get(stream)?.end(); },
    reset: async (stream) => { sockets.get(stream)?.destroy(); },
  };
  const tunnel = new LinkPage(call, link, native, failed);
  cleanups.push(() => tunnel.close());
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const stream = ++next;
    sockets.set(stream, socket);
    let ended = false;
    socket.on("error", () => {});
    socket.on("end", () => { ended = true; void tunnel.receive(stream, undefined, true); });
    socket.on("close", () => { sockets.delete(stream); if (!ended) tunnel.reset(stream); });
    void (async () => {
      for (;;) {
        await once(socket, "readable").catch(() => undefined);
        for (let data = socket.read() as Buffer | null; data; data = socket.read() as Buffer | null) await tunnel.receive(stream, data, false);
        if (socket.destroyed || socket.readableEnded) return;
      }
    })();
  });
  return { tunnel, failed, link, port: await listen(server) };
}

async function fetchBody(port: number, path = "/"): Promise<{ response: IncomingMessage; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ response, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    }).on("error", reject);
  });
}

const dimensions = process.env.PWR_PHONE_PREVIEW_SCALING === "1"
  ? [[2, 12288], [4, 12288], [8, 12288], [2, 24576], [2, 49152], [4, 24576], [8, 49152]]
  : [[2, 49152]];

it.each(dimensions)("shipping preview fences policy and replaced pages with %i owners and %i bytes", async (owners, size) => {
  onTestFinished(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
  const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 10000 }, (_, n) => n + 1)), owners, true);
  const [owner, unrelated] = g.owners;
  // Both peers run this checkout. This is not a mixed-version compatibility test.
  const tcp = g.gateway.carrier.profiles.get(Pwf3ProfileId.REALTIME_TCP);
  expect(tcp).toBeDefined();
  expect(g.links[0]!.client.profiles?.get(Pwf3ProfileId.REALTIME_TCP)).toBe(tcp);
  const distinctRefusals = tcp! >= 4;
  expect(g.phone.pin.scopes).toBe(7n);
  expect(g.links[0]!.client.receiveScopes).toBe(135n);
  expect(g.links[1]!.client.receiveScopes).toBe(7n);
  const payload = Buffer.alloc(size, "p");
  let hits = 0, connections = 0;
  const declare = vi.spyOn(owner!.services!, "declareLink");
  const web = createHttpServer((_req, res) => { hits++; res.end(payload); });
  web.on("connection", () => { connections++; });
  const port = await listen(web);
  const params = () => tuple("open", tuple(thread.id, thread.backend), "http", "localhost", port, owner!.id);
  const call = (value: ReturnType<typeof tuple>) => g.phone.viewer.read("connect.link", value);
  const open = async () => Number((await call(params())).get(1));
  await expect(g.settle(call(params()))).rejects.toMatchObject(distinctRefusals ? {
    code: 514,
    detail: `This thread has not mentioned port ${port}. Ask its agent to advertise the port, then use Ports.`,
  } : { code: 1028 });
  expect(await owner!.services!.list({ backend: "codex", threadId: thread.id })).toEqual([]);
  owner!.namedPorts.add(port);
  const declarations = declare.mock.calls.length;
  owner!.permissions.portForwarding = false;
  await expect(g.settle(call(params()))).rejects.toMatchObject(distinctRefusals ? {
    code: 514,
    detail: "Port forwarding is disabled on the owning machine. Enable Allow port forwarding in its Federation settings.",
  } : { code: 1028 });
  const checks = owner!.namesPort.mock.calls.length;
  g.directory.stale = true;
  await expect(g.settle(call(params()))).rejects.toMatchObject(distinctRefusals ? {
    code: 1028, detail: "The owner could not confirm opening this link.",
  } : { code: 1028 });
  expect(owner!.namesPort).toHaveBeenCalledTimes(checks);
  expect(hits).toBe(0);
  expect(connections).toBe(0);
  expect(declare).toHaveBeenCalledTimes(declarations);
  owner!.permissions.portForwarding = true;
  g.directory.stale = false;
  await g.switchOwner();
  const first = await g.settle(page({ call, open }, port));
  const before = { ...g.phone.wire.bytes };
  const firstResponse = await g.settle(fetchBody(first.port));
  expect(firstResponse.response.statusCode).toBe(200);
  expect(firstResponse.body).toEqual(payload);
  expect(hits).toBe(1);
  const bytes = { up: g.phone.wire.bytes.up - before.up, down: g.phone.wire.bytes.down - before.down };
  expect(bytes.up + bytes.down).toBeLessThan(size + 12000);
  const session = g.phone.session;
  await g.switchOwner();
  expect(g.phone.session).toBe(session);
  expect(session.signal.aborted).toBe(false);
  await expect(g.settle(call(tuple("push", first.link, [tuple(99, Uint8Array.from(Buffer.from("old")))])))).rejects.toBeInstanceOf(ReadError);
  const replacement = await g.settle(page({ call, open }, port));
  const replacementResponse = await g.settle(fetchBody(replacement.port));
  expect(replacementResponse.response.statusCode).toBe(200);
  expect(replacementResponse.body).toEqual(payload);
  await g.settle(call(tuple("close", first.link)));
  const retainedResponse = await g.settle(fetchBody(replacement.port));
  expect(retainedResponse.response.statusCode).toBe(200);
  expect(retainedResponse.body).toEqual(payload);
  expect(hits).toBe(3);
  await g.settle(call(tuple("close", replacement.link)));
  const readOnly = await g.dial(3n);
  const checked = owner!.namesPort.mock.calls.length;
  await expect(g.settle(readOnly.viewer.read("connect.link", params()))).rejects.toMatchObject({ code: 514 });
  expect(owner!.namesPort).toHaveBeenCalledTimes(checked);
  for (const other of g.owners.slice(1)) expect(other.namesPort).not.toHaveBeenCalled();
  expect(g.reads.get(unrelated!.id) ?? 0).toBe(0);
  expect(g.legacy).not.toHaveBeenCalled();
  for (const service of await owner!.services!.list({ backend: "codex", threadId: thread.id })) {
    expect(owner!.services!.leaseHolders(service.serviceId)).toEqual([]);
  }
  readOnly.close();
  g.phone.close();
  await g.drained();
  expect(g.bindings()).toEqual({ feeds: 0, relays: 0, pending: 0 });
  g.close();
  for (const phone of g.phones) expect(g.listeners(phone)).toEqual([0, 0, 0, 0]);
  process.stdout.write("PWR1047_PREVIEW=" + JSON.stringify({ owners, size, bytes, hits }) + "\n");
});
