import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, get as httpGet, type IncomingMessage } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { WebSocket, WebSocketServer } from "ws";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { ThreadService } from "@pwragent/shared/contracts/federation-services";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { LinkPage, loopbackLink, type NativePage } from "../../../../../apps/ios/links";
import { ReadError, tuple } from "../../../../../packages/federation/relay/viewer";
import type { ConnectActionsPort } from "../federation/connect-actions";
import type { ConnectLinksPort } from "../federation/connect-links";
import { ConnectReads } from "../federation/connect-reads";
import type { ConnectThreadOwner } from "../federation/connect-threads";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { parseServiceLink } from "../federation/federation-service-links";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { FederationServices, registerFederationServices, SERVICE_METHOD_CAPABILITIES } from "../federation/federation-services";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { connectPhone } from "./helpers/connect-phone";

vi.mock("electron", () => ({}));

const thread = { backend: "codex" as const, threadId: "thread-a" };
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function listen(server: Server | ReturnType<typeof createHttpServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => { server.close(); if ("closeAllConnections" in server) server.closeAllConnections(); });
  return (server.address() as AddressInfo).port;
}

/** The shipped phone client, session, gateway and port leases. Only Swift's listener is a stand-in. */
async function setup(options: { scopes?: bigint; version?: number; named?: () => boolean } = {}) {
  const state = { allowed: true, sends: true };
  const services = new FederationServices({
    instanceId: "gateway", allowForwarding: () => state.allowed,
    threadExists: async ({ threadId }) => threadId === thread.threadId,
    threadNamesPort: async () => options.named?.() ?? true,
  });
  const runtime = new DesktopFederationRuntime();
  (runtime as unknown as { localInstanceId: string }).localInstanceId = "gateway";
  vi.spyOn(runtime, "threadServices").mockReturnValue(services as never);
  cleanups.push(() => services.dispose(), () => runtime.stop());
  const links: ConnectLinksPort = {
    allows: (session) => state.sends && (session.scopes & 7n) === 7n,
    open: (device, link, signal) => runtime.openPhoneLink(device, link, signal),
  };
  const connectBridge = new ConnectBridge();
  const id = randomUUID();
  const reads = new ConnectReads({
    index: async () => ({ directories: [], threads: [] }) as unknown as NavigationQueryIndex, links,
    gateway: { local: () => "gateway", owners: () => new Map(), labels: () => new Map(), retained: () => undefined, setEventSubscriptions: () => {} },
  } as unknown as ConnectThreadOwner & ConnectActionsPort);
  cleanups.push(() => reads.dispose());
  const phone = await connectPhone({ id, connectBridge,
    identity: Pwf3IdentityKeyStore.fromPem(id, generateFederationIdentityKeyPair().privateKeyPem) },
  reads, options.scopes ?? 15n, undefined, true, options.version);
  cleanups.push(() => phone.close());
  const call = (params: ReturnType<typeof tuple>) => phone.viewer.read("connect.link", params);
  const open = async (port: number, host = "localhost") =>
    (await call(tuple("open", tuple(thread.threadId, thread.backend), "http", host, port))).get(1) as number;
  /** Connections the gateway still tracks, on every page. */
  const tracked = () => {
    const { links } = (reads as unknown as { links: { links: Map<unknown, Map<number, { streams: Map<number, unknown> }>> } }).links;
    return [...links.values()].flatMap((pages) => [...pages.values()].map(({ streams }) => streams.size)).reduce((a, b) => a + b, 0);
  };
  return { state, services, runtime, phone, call, open, tracked };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** What Swift does: one loopback listener whose connections are numbered streams. */
async function page({ call, open }: Pick<Setup, "call" | "open">, port: number) {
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

it("reads the same port from a link as the desktop does", () => {
  const url = fc.tuple(fc.constantFrom("http://", "https://", "HTTP://", "ftp://", ""),
    fc.constantFrom("localhost", "a.localhost", "127.0.0.1", "[::1]", "127.0.0.2", "localhost.example", "LOCALHOST", "evil-localhost"),
    fc.constantFrom("", ":80", ":5173", ":65535", ":65536", ":"), fc.constantFrom("", "/", "/a?b=1#c", "?x")).map((parts) => parts.join(""));
  fc.assert(fc.property(url, (text) => {
    const { url: _url, ...phone } = loopbackLink(text) ?? { url: undefined };
    expect(phone).toEqual(parseServiceLink(text) ?? {});
  }), { numRuns: 100 });
});

describe("a page behind an iPhone's localhost link", () => {
  it("loads pages, large files in parallel and hot reload from the owner's own server", async () => {
    const file = randomBytes(1_500_000);
    const web = createHttpServer((request, response) => {
      if (request.url === "/file") response.end(file);
      else response.setHeader("X-Host", request.headers.host ?? "").end("Hello from the owner");
    });
    const reload = new WebSocketServer({ server: web });
    reload.on("connection", (socket) => socket.on("message", (text) => socket.send("echo " + String(text))));
    const owner = await setup();
    const opened = await page(owner, await listen(web));
    const { body, response } = await fetchBody(opened.port);
    expect([String(body), response.headers["x-host"]]).toEqual(["Hello from the owner", "127.0.0.1:" + opened.port]);

    const socket = new WebSocket("ws://127.0.0.1:" + opened.port);
    await once(socket, "open");
    // More at once than the owner lends one viewer: the rest wait their turn.
    const files = await Promise.all(Array.from({ length: 12 }, () => fetchBody(opened.port, "/file")));
    expect(files.every(({ body: copy }) => copy.equals(file))).toBe(true);
    socket.send("change");
    expect(String((await once(socket, "message"))[0])).toBe("echo change");
    socket.close();
    expect(opened.failed).not.toHaveBeenCalled();
  });

  it("uploads more than either side buffers, and passes on a half-close", async () => {
    const sink = createServer({ allowHalfOpen: true }, (socket) => {
      const hash = createHash("sha256");
      socket.on("data", (data) => hash.update(data));
      socket.on("end", () => socket.end(hash.digest("hex")));
    });
    const opened = await page(await setup(), await listen(sink));
    const sent = randomBytes(3_000_000);
    const client = connect({ port: opened.port, host: "127.0.0.1", allowHalfOpen: true });
    client.end(sent);
    let reply = "";
    for await (const data of client) reply += String(data);
    expect(reply).toBe(createHash("sha256").update(sent).digest("hex"));
  });

  it("serves connections in whatever order the page first uses them", async () => {
    const echo = createServer((socket) => { socket.on("error", () => {}); socket.pipe(socket); });
    const opened = await page(await setup(), await listen(echo));
    const clients: Socket[] = [];
    for (let count = 0; count < 4; count++) {
      const client = connect(opened.port, "127.0.0.1");
      clients.push(client);
      await once(client, "connect");
    }
    for (const client of [2, 0, 3, 1].map((index) => clients[index]!)) {
      client.write("hello " + clients.indexOf(client));
      expect(String((await once(client, "data"))[0])).toBe("hello " + clients.indexOf(client));
      client.destroy();
    }
  });

  it("pauses a connection the page is not reading, while others go on", async () => {
    let written = 0;
    const web = createHttpServer((request, response) => {
      if (request.url !== "/stream") return void response.end("ok");
      const more = () => { while (!response.destroyed && response.write(Buffer.alloc(64 * 1024))) written += 64 * 1024; };
      response.on("drain", more);
      more();
    });
    const opened = await page(await setup(), await listen(web));
    const stalled = await new Promise<IncomingMessage>((resolve) => {
      httpGet({ host: "127.0.0.1", port: opened.port, path: "/stream", agent: false }, (response) => {
        response.pause();
        resolve(response);
      }).on("error", () => {});
    });
    await vi.waitFor(async () => {
      const before = written;
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      expect(written).toBe(before);
    }, { timeout: 4000 });
    // Kernel buffers on two loopback hops, plus what each side may queue.
    expect(written).toBeLessThan(16 * 1024 * 1024);
    expect(String((await fetchBody(opened.port)).body)).toBe("ok");
    stalled.destroy();
  });

  it("refuses what a desktop viewer could not open, and says why", async () => {
    const port = await listen(createHttpServer((_request, response) => response.end("ok")));
    let named = false;
    const owner = await setup({ named: () => named });
    await expect(owner.open(port)).rejects.toThrow("has not mentioned port " + port);
    named = true;
    owner.state.allowed = false;
    await expect(owner.open(port)).rejects.toThrow("Port forwarding is disabled on the owning machine");
    owner.state.allowed = true;
    owner.state.sends = false;
    await expect(owner.open(port)).rejects.toThrow("cannot send");
    owner.state.sends = true;
    const other = await owner.call(tuple("open", tuple("another", "codex"), "http", "localhost", port)).catch((error: Error) => error);
    expect(other).toBeInstanceOf(ReadError);
    // Nothing the refusals did may end the phone's session.
    await expect(owner.open(port)).resolves.toBeGreaterThan(0);
  });

  it.each([["a read-only phone", { scopes: 3n }], ["a gateway before CONNECT v8", { version: 7 }]])("does not offer pages to %s", async (_name, options) => {
    const owner = await setup(options);
    expect(owner.phone.viewer.links && (owner.phone.viewer.scopes & 7) === 7).toBe(false);
    await expect(owner.open(3000)).rejects.toThrow();
  });

  it("ends the page with the reason when the operator turns port forwarding off", async () => {
    const port = await listen(createHttpServer((_request, response) => response.end("ok")));
    const owner = await setup();
    const opened = await page(owner, port);
    expect(String((await fetchBody(opened.port)).body)).toBe("ok");
    owner.state.allowed = false;
    await expect(fetchBody(opened.port)).rejects.toThrow();
    await vi.waitFor(() => expect(opened.failed).toHaveBeenCalledOnce());
    expect(String(opened.failed.mock.calls[0]![0])).toContain("stopped forwarding the port");
  });

  it("opens a page of another computer's thread through this gateway, under that computer's rules", async () => {
    const web = createHttpServer((_request, response) => response.end("from the other computer"));
    const port = await listen(web);
    let allowed = true;
    const remote = new FederationServices({ instanceId: "other", allowForwarding: () => allowed,
      threadExists: async () => true, threadNamesPort: async () => true });
    const router = new FederationRouter({ localInstanceId: "other", methodCapabilities: SERVICE_METHOD_CAPABILITIES });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "gateway", remoteInstanceId: "other", defaultTimeoutMs: 2000,
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "gateway" }); } });
    router.registerConnection({ peerId: "gateway", capabilities: ["service_forward_v1"], sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    registerFederationServices(router, remote);
    cleanups.push(() => remote.dispose(), () => rpc.rejectAll(new Error("done")));
    const owner = await setup();
    const peer = { id: "other", status: "connected", capabilities: ["service_forward_v1"] };
    const internals = owner.runtime as unknown as { visiblePeers(): unknown[]; viewerCapabilitiesFor(): string[]; rpcFor(): unknown };
    vi.spyOn(internals, "visiblePeers").mockImplementation(() => [peer]);
    vi.spyOn(internals, "viewerCapabilitiesFor").mockReturnValue(["service_forward_v1"]);
    vi.spyOn(internals, "rpcFor").mockReturnValue(rpc);
    // This machine's own setting does not lend another computer's port.
    owner.state.allowed = false;
    const open = async (target: number) => (await owner.call(
      tuple("open", tuple(thread.threadId, thread.backend), "http", "localhost", target, "other"))).get(1) as number;
    const opened = await page({ call: owner.call, open }, port);
    expect(String((await fetchBody(opened.port)).body)).toBe("from the other computer");
    const [service] = await remote.list(thread);
    expect(remote.leaseHolders(service!.serviceId)).toEqual(["gateway"]);
    opened.tunnel.close();
    await vi.waitFor(() => expect(remote.leaseHolders(service!.serviceId)).toEqual([]));

    allowed = false;
    await expect(open(port)).rejects.toThrow("Port forwarding is disabled on the owning machine");
    peer.status = "disconnected";
    await expect(open(port)).rejects.toThrow("The machine that runs this thread is not connected.");
  });

  it("releases the port when the page or the phone goes away", async () => {
    const connections = new Set<Socket>();
    const server = createServer((socket) => { connections.add(socket); socket.resume(); socket.on("close", () => connections.delete(socket)); socket.on("error", () => {}); });
    const owner = await setup();
    const port = await listen(server);
    const holders = async () => (await owner.services.list(thread)).flatMap((service: ThreadService) => owner.services.leaseHolders(service.serviceId));
    for (const leave of [(opened: Awaited<ReturnType<typeof page>>) => opened.tunnel.close(), () => owner.phone.close()]) {
      const opened = await page(owner, port);
      connect(opened.port, "127.0.0.1").on("error", () => {}).write("hello");
      await vi.waitFor(() => expect(connections.size).toBe(1));
      expect(await holders()).toEqual(["phone:" + owner.phone.user.id]);
      leave(opened);
      await vi.waitFor(() => expect(connections.size).toBe(0));
      expect(await holders()).toEqual([]);
    }
  });

  describe("on the wire", () => {
    type Change = { stream: number; data?: Uint8Array; end?: boolean; reset?: boolean; hold?: boolean };
    /** Raw calls, so nothing on the phone's side hides what the gateway does. */
    async function raw(serve: (socket: Socket, count: number) => void) {
      let count = 0;
      const open = new Set<Socket>();
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        open.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => open.delete(socket));
        socket.on("end", () => socket.end());
        serve(socket, ++count);
      });
      const owner = await setup();
      const link = await owner.open(await listen(server));
      // Opening a link first probes that something answers on the port.
      for (const socket of open) socket.resume();
      await vi.waitFor(() => expect(open.size).toBe(0));
      count = 0;
      const push = (...items: Change[]) => owner.call(tuple("push", link,
        items.map(({ stream, data, end, reset, hold }) => tuple(stream, data, end || undefined, reset || undefined, hold))));
      const pull = async (): Promise<Change[]> => ((await owner.call(tuple("pull", link))).get(1) as Map<number, unknown>[]).map((item) => ({
        stream: item.get(1) as number, data: item.get(2) as Uint8Array | undefined, end: item.get(3) === true,
        reset: item.get(4) === true, hold: item.get(5) as boolean | undefined,
      }));
      return { push, pull, open, connections: () => count };
    }
    const text = (value: string) => Uint8Array.from(Buffer.from(value));

    it("sends nothing on a held connection until the phone resumes it", async () => {
      const { push, pull } = await raw((socket) => socket.on("data", (data) => socket.write(data)));
      await push({ stream: 1, data: text("held"), hold: true }, { stream: 2, data: text("free") });
      const seen: Change[] = [];
      while (!seen.some(({ stream, data }) => stream === 2 && data)) seen.push(...await pull());
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      await push({ stream: 2, data: text("more") });
      while (seen.filter(({ stream, data }) => stream === 2 && data).length < 2) seen.push(...await pull());
      expect(seen.filter(({ stream }) => stream === 1)).toEqual([]);
      await push({ stream: 1, hold: false });
      const resumed = (await pull()).find(({ stream }) => stream === 1);
      expect(String(Buffer.from(resumed!.data!))).toBe("held");
    });

    it("asks the phone to pause a connection whose server stopped reading, then to go on", async () => {
      let server: Socket | undefined;
      const { push, pull } = await raw((socket) => { server = socket.pause(); });
      const data = new Uint8Array(32768);
      let hold: Change | undefined;
      // Kernel buffers take some first: 1 MB on macOS, 3 MB on Linux. 8 MB would mean no pause ever comes.
      const waiting = (async () => { while (!hold) hold = (await pull()).find((item) => item.hold); })();
      for (let sent = 0; !hold && sent < 256; sent++) await push({ stream: 1, data });
      await waiting;
      expect(hold).toMatchObject({ stream: 1, hold: true });
      server!.resume();
      let resumed: Change | undefined;
      while (!resumed) resumed = (await pull()).find((item) => item.hold === false);
      expect(resumed.stream).toBe(1);
    });

    it("serves the connections that waited before the ones it just served", async () => {
      const { push, pull } = await raw((socket) => socket.once("data", () => socket.write(Buffer.alloc(400_000))));
      await push(...[1, 2, 3, 4, 5, 6].map((stream) => ({ stream, data: text("go") })));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      const served = new Set<number>();
      for (let round = 0; round < 3; round++) for (const { stream, data } of await pull()) if (data) served.add(stream);
      expect([...served].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it("drops a reset connection at once, and starts none for a late change to it", async () => {
      const { push, open, connections } = await raw((socket) => { socket.resume(); });
      await push({ stream: 1, data: text("hello") }, { stream: 2, data: text("hello") });
      await vi.waitFor(() => expect(open.size).toBe(2));
      await push({ stream: 1, reset: true });
      await vi.waitFor(() => expect(open.size).toBe(1));
      await push({ stream: 1, data: text("late") }, { stream: 3, data: text("new") });
      await vi.waitFor(() => expect(open.size).toBe(2));
      expect(connections()).toBe(3);
    });
  });

  it("asks the computer to pause while the page takes no bytes, and tells it of a dropped connection", async () => {
    const pushed: unknown[] = [];
    const pulls: PromiseWithResolvers<Map<number, never>>[] = [];
    const taking = Promise.withResolvers<void>();
    const tunnel = new LinkPage(async (params) => {
      if (params.get(1) === "push") pushed.push(...params.get(3) as Map<number, unknown>[]);
      if (params.get(1) !== "pull") return new Map();
      const next = Promise.withResolvers<Map<number, never>>();
      pulls.push(next);
      return await next.promise;
    }, 1, { write: () => taking.promise, end: async () => {}, reset: async () => {} }, () => {});
    cleanups.push(() => tunnel.close());
    await tunnel.receive(1, Uint8Array.of(1), false);
    await tunnel.receive(2, Uint8Array.of(2), false);
    pushed.length = 0;
    pulls.at(-1)!.resolve(tuple(Array.from({ length: 10 }, () => tuple(1, new Uint8Array(32768)))) as never);
    await vi.waitFor(() => expect(pushed).toEqual([tuple(1, undefined, undefined, undefined, true)]));
    taking.resolve();
    await vi.waitFor(() => expect(pushed.at(-1)).toEqual(tuple(1, undefined, undefined, undefined, false)));
    tunnel.reset(2);
    await vi.waitFor(() => expect(pushed.at(-1)).toEqual(tuple(2, undefined, undefined, true)));
  });

  type Connection = { chunks: number[]; readEvery: number; dropAfter?: number };
  const connection: fc.Arbitrary<Connection> = fc.record({
    chunks: fc.array(fc.oneof(fc.integer({ min: 1, max: 200 }), fc.constantFrom(32767, 32768, 32769, 48000, 65536, 300_000)), { minLength: 1, maxLength: 6 }),
    readEvery: fc.constantFrom(0, 0, 1, 4),
    dropAfter: fc.option(fc.nat(6), { nil: undefined, freq: 3 }),
  });

  it("carries every connection's bytes in order and leaves none behind, whatever closes when", async () => {
    const echo = createServer({ allowHalfOpen: true }, (socket) => { socket.on("error", () => {}); socket.pipe(socket); });
    const owner = await setup();
    const opened = await page(owner, await listen(echo));
    const local = (opened.tunnel as unknown as { streams: Map<number, unknown> }).streams;
    const drive = async ({ chunks, readEvery, dropAfter }: Connection) => {
      const client = connect({ port: opened.port, host: "127.0.0.1", allowHalfOpen: true });
      client.on("error", () => {});
      await once(client, "connect");
      const sent = createHash("sha256"), received = createHash("sha256");
      const reading = (async () => {
        for await (const data of client) {
          received.update(data as Buffer);
          if (readEvery) await new Promise((resolve) => { setTimeout(resolve, readEvery); });
        }
      })().catch(() => undefined);
      for (const [index, size] of chunks.entries()) {
        if (index === dropAfter) { client.destroy(); return; }
        const data = randomBytes(size);
        sent.update(data);
        client.write(data);
        if (index % 2) await new Promise((resolve) => { setImmediate(resolve); });
      }
      client.end();
      await reading;
      expect(received.digest("hex")).toBe(sent.digest("hex"));
    };
    await fc.assert(fc.asyncProperty(fc.array(connection, { minLength: 1, maxLength: 14, size: "max" }), async (connections) => {
      await Promise.all(connections.map(drive));
      await vi.waitFor(() => expect([local.size, owner.tracked()]).toEqual([0, 0]), { timeout: 2000 });
      expect(opened.failed).not.toHaveBeenCalled();
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  }, Number(process.env.MBT_RUNS ?? 0) ? 120_000 : undefined);
});
