import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, get as httpGet, type IncomingMessage } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { WebSocket, WebSocketServer } from "ws";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { ThreadService } from "@pwragent/shared/contracts/federation-services";
import { validatePwf3Request, type Dispatch } from "@pwragent/shared/contracts/pwf3-registry";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { body as wireBody } from "@pwragent/federation/pwf3-navigation/wire";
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
import { network } from "./helpers/pwf3-desktop-network";
import { ThreadServers } from "../federation/thread-servers";
import { declareNativeThreadService } from "../federation/pwf3-desktop-remote-services";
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
      const owner = await setup();
      const server = createServer({ allowHalfOpen: true });
      // The link can open before the server accepts its probe. Drain that socket
      // separately so only page streams reach serve or count as connections.
      const probeClosed = new Promise<void>((resolve) => {
        server.once("connection", (socket) => {
          socket.on("error", () => {});
          socket.once("close", () => resolve());
          socket.resume().end();
        });
      });
      const link = await owner.open(await listen(server));
      await probeClosed;

      let count = 0;
      const open = new Set<Socket>();
      server.on("connection", (socket) => {
        open.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => open.delete(socket));
        socket.on("end", () => socket.end());
        serve(socket, ++count);
      });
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

async function nativeOwner(routed: boolean, version?: number, tcpVersion?: number, older?: "viewer" | "gateway" | "backup") {
  const fixture = await setup({ scopes: 7n });
  const { runtime } = fixture;
  const state: { started: string; running: boolean; startedAt?: number } = { started: "first", running: true };
  const signal = vi.fn(() => { state.running = false; });
  const listeners = vi.fn(async () => state.running ? [{ pid: 42, port: 4000, command: "node" }] : []);
  const servers = new ThreadServers({
    self: 1, alive: () => state.running, signal,
    probe: { listeners, processes: async () => new Map([[42, {
      pid: 42, pgid: 42, ppid: 1, started: state.started, marks: ["codex:t"],
    }]]), startedAt: () => state.startedAt },
  });
  const trace: string[] = [];
  const declarations: Extract<Dispatch, { tag: "tcp.declareLink" }>[] = [];
  const net = await network(routed, false, undefined, (to, from, frame) => {
    if (frame.lane === 4 && frame.frameType === 4) trace.push(from + "/" + to + "/raw");
    if (frame.lane !== 2 || frame.frameType !== 1) return;
    const fields = wireBody(frame.payload);
    const method = String(fields.get(1));
    const params = fields.get(3);
    if (to === "owner" && method === "command.dispatch") {
      const command = validatePwf3Request(method, params!);
      if (command.tag === "tcp.declareLink") declarations.push(command);
    }
    trace.push(from + "/" + to + "/" + method + "/" + (params instanceof Map ? params.get(1) : ""));
  }, version, false, false, older ? { side: older, tcp: 3 } : undefined, servers, tcpVersion);
  const capabilities = ["service_forward_v1", "service_forward_v2"] as const;
  for (const node of [net.owner, net.viewer, net.gateway]) {
    if (!node) continue;
    node.caps.push(...capabilities);
    node.permissions.portForwarding = true;
  }
  const local = { list: vi.fn(async () => []), stop: vi.fn(async () => {}) };
  const rpcFor = vi.fn(() => { throw new Error("Unexpected legacy RPC"); });
  const peer = { id: "owner", status: "connected", capabilities, receiverPermissions: net.owner.permissions };
  Object.assign(runtime, {
    application: net.viewer.engine, localInstanceId: "viewer", threadServers: local, rpcFor,
    visiblePeers: () => [peer], viewerCapabilitiesFor: () => capabilities,
  });
  const target = { backend: "codex", threadId: "t", instanceId: "owner", viewId: "v" } as const;
  const watch = () => runtime.threadServiceAction(5, { ...target, action: "watch", discover: true });
  const stop = (serverId: string) => runtime.threadServiceAction(5, { ...target, action: "stop_server", serverId, port: 4000 });
  const open = async (port: number) => (await fixture.call(tuple("open", tuple("t", "codex"), "http", "localhost", port, "owner"))).get(1) as number;
  return { ...fixture, ...net, peer, local, rpcFor, listeners, signal, watch, stop, open, target, trace, declarations, process: state };
}

it.each([false, true])("discovers and stops only the owner's verified server over native RPC (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const results = await Promise.all(Array.from({ length: 12 }, h.watch));
  expect(h.local.list).not.toHaveBeenCalled();
  expect(h.listeners).toHaveBeenCalledTimes(1);
  for (const result of results) expect(result.servers).toEqual([{ serverId: "42:first", port: 4000, command: "node" }]);
  h.process.started = "replacement";
  await expect(h.stop("42:first")).rejects.toThrow();
  expect(h.signal).not.toHaveBeenCalled();
  expect((await h.stop("42:replacement")).servers).toEqual([]);
  expect(h.signal).toHaveBeenCalledExactlyOnceWith(42);
  const ingress = routed ? "gateway" : "viewer";
  expect(h.trace.filter(row => row === ingress + "/owner/domain.read/tcp.servers")).toHaveLength(2);
  expect(h.trace.filter(row => row === ingress + "/owner/command.dispatch/tcp.stopServer")).toHaveLength(2);
  expect(h.trace.join(" ")).not.toMatch(/federation\.envelope|services\.v[12]\./);
  expect(h.local.stop).not.toHaveBeenCalled();
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true].flatMap(routed => [{ routed, version: undefined }, { routed, version: 13 }]))(
  "carries the short-lived mark only from an owner that knows it ($version, routed $routed)", async ({ routed, version }) => {
    const h = await nativeOwner(routed, version);
    h.process.startedAt = Date.now();
    h.listeners.mockResolvedValue([{ pid: 42, port: 50_000, command: "node" }, { pid: 42, port: 4000, command: "node" }]);
    expect((await h.watch()).servers).toEqual([
      { serverId: "42:first", port: 4000, command: "node" },
      { serverId: "42:first", port: 50_000, command: "node", ...(version === undefined && { shortLived: true }) },
    ]);
  });

it.each([false, true])("never sends a remote stop to this machine on a native session (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  await h.watch();
  h.owner.permissions.portForwarding = false;
  await expect(h.stop("42:first")).rejects.toThrow();
  expect(h.local.stop).not.toHaveBeenCalled();
  expect(h.signal).not.toHaveBeenCalled();
});

function declarationKey({ tag, target, owner, requestId }: Extract<Dispatch, { tag: "tcp.declareLink" }>) {
  return { tag, target, owner, requestId };
}

it.each([false, true])("reports advertised forwarding policy before native admission (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const connected = vi.fn();
  const port = await listen(createHttpServer().on("connection", connected));
  const declare = vi.spyOn(h.owner.services, "declareLink");
  // Production derives both the TCP grant and service permission from the same setting.
  h.owner.permissions.portForwarding = false;
  await expect(h.open(port)).rejects.toMatchObject({
    code: E.ERR_SCOPE_DENIED, retryable: false,
    message: "Port forwarding is disabled on the owning machine. Enable Allow port forwarding in its Federation settings.",
  });
  expect(h.declarations).toEqual([]);
  expect(h.trace).toEqual([]);
  expect(declare).not.toHaveBeenCalled();
  expect(h.owner.threadNamesPort).not.toHaveBeenCalled();
  expect(await h.owner.services.list(h.target)).toEqual([]);
  expect(connected).not.toHaveBeenCalled();
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each(["during hashing", "after dispatch"])("dispatches a native link once when the relay changes %s", async timing => {
  const h = await nativeOwner(true, undefined, undefined, "backup");
  const backup = await h.alternate("backup");
  backup.relay.caps.push("service_forward_v1", "service_forward_v2");
  backup.relay.permissions.portForwarding = true;
  const port = await listen(createHttpServer());
  expect(h.client.tcpVersion()).toBe(4);
  const held = timing === "after dispatch" ? h.first.holdReply() : undefined;
  const pending = declareNativeThreadService(h.client, { ...h.target, protocol: "http", host: "localhost", port }, 5000);
  // Switch at the hash await, or hold the real response until the v4 route has closed.
  const deliver = held && await held;
  backup.select();
  expect(h.client.tcpVersion()).toBe(3);
  if (deliver) {
    h.first.disconnect();
    await expect(pending).rejects.toThrow("could not confirm");
    deliver();
    expect(h.declarations[0]!.target.refusalReason).toBe(true);
  } else {
    const service = await pending;
    const [command] = h.declarations;
    expect(command!.target).toEqual({ backend: "codex", threadId: "t" });
    expect(await h.client.receipt(declarationKey(command!))).toMatchObject({ outcome: "completed", result: service });
  }
  const via = deliver ? "gateway" : "backup";
  expect(h.declarations).toHaveLength(1);
  expect(h.trace.filter(row => row.includes("/command.dispatch/tcp.declareLink"))).toEqual([
    `viewer/${via}/command.dispatch/tcp.declareLink`, `${via}/owner/command.dispatch/tcp.declareLink`,
  ]);
  expect(h.owner.threadNamesPort).toHaveBeenCalledOnce();
  expect(h.legacy).not.toHaveBeenCalled();
});

type Move = "hash declaration" | "after declaration" | "hash lease" | "after lease" | "before publication";

async function movingPhone(timing: Move, older?: "gateway" | "backup") {
  const h = await nativeOwner(true, undefined, undefined, older);
  const next = await h.alternate("backup");
  next.relay.caps.push("service_forward_v1", "service_forward_v2");
  next.relay.permissions.portForwarding = true;
  const hits = vi.fn();
  const port = await listen(createHttpServer((_request, response) => {
    hits();
    response.end("from the selected owner");
  }));
  if (timing === "before publication") {
    const open = h.runtime.openPhoneLink.bind(h.runtime);
    vi.spyOn(h.runtime, "openPhoneLink").mockImplementationOnce(async (...args) => {
      const target = await open(...args);
      next.select();
      return target;
    });
    return { ...h, next, port, hits };
  }
  // Move one real command at its digest await or at delivery of its receipt.
  const client = h.viewer.engine.client.bind(h.viewer.engine);
  let moved = false;
  vi.spyOn(h.viewer.engine, "client").mockImplementation(peer => {
    const current = client(peer);
    if (!current) return;
    const command = current.command.bind(current);
    vi.spyOn(current, "command").mockImplementation(async (...args) => {
      const pending = command(...args);
      const tag = timing.endsWith("lease") ? "tcp.lease" : "tcp.declareLink";
      if (!moved && args[0].tag === tag) {
        moved = true;
        if (timing.startsWith("after")) await pending;
        next.select();
      }
      return pending;
    });
    return current;
  });
  return { ...h, next, port, hits };
}

it.each([
  [4, 4], [3, 4], [4, 3],
] as const)("serves HTTP on the relay selected during declaration hashing (TCP v%s to v%s)", async (from, to) => {
  const h = await movingPhone("hash declaration", from === 3 ? "gateway" : to === 3 ? "backup" : undefined);
  const link = await h.open(h.port);
  const [service] = await h.owner.services.list(h.target);
  const holders = () => h.owner.services.leaseHolders(service!.serviceId);
  expect(holders()).toEqual(["viewer"]);
  expect(h.declarations).toHaveLength(1);
  for (const tag of ["declareLink", "lease"]) {
    expect(h.trace.filter(row => row.endsWith("/owner/command.dispatch/tcp." + tag)))
      .toEqual(["backup/owner/command.dispatch/tcp." + tag]);
  }
  const get = Buffer.from("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  await h.call(tuple("push", link, [tuple(1, get)]));
  const chunks: Uint8Array[] = [];
  let ended = false;
  while (!ended) {
    const items = (await h.call(tuple("pull", link))).get(1) as Map<number, unknown>[];
    for (const item of items) {
      expect(item.get(4)).not.toBe(true);
      if (item.has(2)) chunks.push(item.get(2) as Uint8Array);
      if (item.get(3)) ended = true;
    }
  }
  expect(Buffer.concat(chunks).toString()).toMatch(/^HTTP\/1.1 200 [\s\S]*from the selected owner$/);
  expect(h.hits).toHaveBeenCalledOnce();
  if (from === 4 && to === 4) {
    // Both routes are still live. A delivered page cannot follow a second switch.
    h.viewer.routes.set("owner", "gateway");
    h.owner.routes.set("viewer", "gateway");
    await expect(h.call(tuple("push", link, [tuple(2, get)]))).rejects.toThrow("route changed");
  } else {
    // Closing the obsolete ingress must not close the live lease.
    h.first.disconnect();
    await h.call(tuple("push", link, [tuple(1, undefined, true)]));
    expect(holders()).toEqual(["viewer"]);
  }
  await h.call(tuple("close", link));
  await vi.waitFor(() => expect(holders()).toEqual([]));
  expect(h.trace.filter(row => row.endsWith("/owner/command.dispatch/tcp.release"))).toHaveLength(1);
  expect(h.hits).toHaveBeenCalledOnce();
  expect(h.legacy).not.toHaveBeenCalled();
});

it("does not borrow the original relay's permission when the replacement refuses TCP", async () => {
  const h = await movingPhone("hash declaration");
  h.next.relay.permissions.portForwarding = false;
  await expect(h.open(h.port)).rejects.toThrow();
  expect(h.owner.threadNamesPort).not.toHaveBeenCalled();
  expect(await h.owner.services.list(h.target)).toEqual([]);
  expect(h.hits).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each(["after declaration", "hash lease", "after lease", "before publication"] as const)(
  "refuses a stale phone page before returning a handle (%s)", async timing => {
    const h = await movingPhone(timing);
    await expect(h.open(h.port)).rejects.toThrow();
    const [service] = await h.owner.services.list(h.target);
    expect(h.declarations).toHaveLength(1);
    const leased = timing === "after lease" || timing === "before publication" ? 1 : 0;
    expect(h.trace.filter(row => row.endsWith("/owner/command.dispatch/tcp.lease"))).toHaveLength(leased);
    await vi.waitFor(() => expect(h.owner.services.leaseHolders(service!.serviceId)).toEqual([]));
    expect(h.trace.filter(row => row.endsWith("/owner/command.dispatch/tcp.release"))).toHaveLength(leased);
    expect(h.hits).not.toHaveBeenCalled();
    expect(h.legacy).not.toHaveBeenCalled();
  });

it.each([false, true])("recovers native refusals but leaves an identical error after publication uncertain (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const connected = vi.fn();
  const port = await listen(createHttpServer().on("connection", connected));
  const original = h.owner.services.declareLink.bind(h.owner.services);
  const declare = vi.spyOn(h.owner.services, "declareLink");
  const unmentioned = `This thread has not mentioned port ${port}. Ask its agent to advertise the port, then use Ports.`;
  const decisions = [
    ["port_unmentioned", unmentioned],
    ["forwarding_disabled", "Port forwarding is disabled on the owning machine. Enable Allow port forwarding in its Federation settings."],
  ] as const;
  // Isolate service decisions after admission. Directory policy is checked separately above.
  for (const [reason, message] of decisions) {
    h.owner.threadNamesPort.mockResolvedValue(reason !== "port_unmentioned");
    h.owner.allowForwarding.mockReturnValue(reason !== "forwarding_disabled");
    await expect(h.open(port)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED, message, retryable: false });
    expect(await h.owner.services.list(h.target)).toEqual([]);
  }
  expect(h.owner.threadNamesPort).toHaveBeenCalledTimes(1);
  expect(connected).not.toHaveBeenCalled();

  // The very same words after the real probe and publication are no evidence of a refusal.
  h.owner.allowForwarding.mockReturnValue(true);
  declare.mockImplementationOnce(async (...args) => {
    await original(...args);
    throw new Error(unmentioned);
  });
  await expect(h.open(port)).rejects.toThrow("could not confirm");
  expect(connected).toHaveBeenCalledOnce();
  const [service] = await h.owner.services.list(h.target);
  expect(service).toMatchObject({ port });
  expect(h.owner.services.leaseHolders(service!.serviceId)).toEqual([]);

  const commands = [...h.declarations];
  expect(commands).toHaveLength(3);
  h.last.disconnect();
  await h.relinkOwner();
  const next = h.viewer.engine.client("owner")!;
  for (const [index, command] of commands.entries()) {
    const receipt = await next.receipt(declarationKey(command));
    const refusal = decisions[index];
    if (refusal) {
      expect(receipt).toMatchObject({ state: "completed", outcome: "failed", result: { refusalReason: refusal[0] } });
    } else {
      expect([receipt.state, receipt.outcome, receipt.result]).toEqual(["uncertain", undefined, undefined]);
    }
    expect(await next.command(command)).toEqual(receipt);
  }
  expect(declare).toHaveBeenCalledTimes(3);
  expect(connected).toHaveBeenCalledOnce();
  expect(await h.owner.services.list(h.target)).toEqual([service]);
  expect(h.trace.join(" ")).not.toMatch(/tcp\.(services|lease)|raw/);
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("withholds a late native refusal after the phone loses send access (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  h.owner.threadNamesPort.mockResolvedValue(false);
  const held = h.first.holdReply();
  const opening = h.open(4500);
  const deliver = await held;
  h.state.sends = false;
  deliver();
  await expect(opening).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED, message: "PWF3 read refused" });
  h.state.sends = true;
  // With stale directory data, a bare scope denial cannot identify the reason.
  h.peer.receiverPermissions = { ...h.owner.permissions };
  h.owner.permissions.portForwarding = false;
  await expect(h.open(4500)).rejects.toMatchObject({ message: "The owner could not confirm opening this link." });
  await expect(h.client.receipt(declarationKey(h.declarations[0]!))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(h.owner.threadNamesPort).toHaveBeenCalledOnce();
  expect(h.rpcFor).not.toHaveBeenCalled();
});

it.each([
  [false, "viewer"], [false, "owner"], [true, "viewer"], [true, "gateway"], [true, "owner"],
] as const)("keeps a plain failed declaration (routed %s, TCP v3 %s)", async (routed, older) => {
  const h = older === "owner" ? await nativeOwner(routed, undefined, 3) : await nativeOwner(routed, undefined, undefined, older);
  expect(h.client.tcpVersion()).toBe(3);
  h.owner.threadNamesPort.mockResolvedValue(false);
  await expect(h.open(4500)).rejects.toThrow();
  const [command] = h.declarations;
  expect(command!.target).toEqual({ backend: "codex", threadId: "t" });
  const receipt = await h.client.receipt(declarationKey(command!));
  expect([receipt.state, receipt.outcome, receipt.result]).toEqual(["completed", "failed", undefined]);
  expect(h.trace.join(" ")).not.toMatch(/tcp\.(services|lease)/);
  expect(h.legacy).not.toHaveBeenCalled();
});

function relayProfiles(h: Awaited<ReturnType<typeof nativeOwner>>, advertised: ReadonlyMap<number, number>) {
  const peer = { id: "downstream", status: "connected" };
  const runtime = Object.assign(h.runtime, {
    visiblePeers: () => [peer],
    remotePeerSources: new Map([[peer.id, "owner"]]),
    remotePeerRoutes: new Map([[peer.id, "owner"]]),
    remotePeerDirectoriesBySource: new Map([["owner", new Map([[peer.id, peer]])]]),
    advertisedSupport: new WeakMap([[peer, { domainProfiles: advertised }]]),
  }) as unknown as { directoryRows(only: Set<string>): Iterable<{ profiles: ReadonlyMap<number, number> }> };
  return () => [...runtime.directoryRows(new Set([peer.id]))][0]!.profiles;
}

it.each([[3, 21], [4, 22], [4, 23], [4, 24], [4, 25]] as const)("caps downstream TCP v%s and review steps v%s at the live relay", async (version, threads) => {
  const h = await nativeOwner(false, threads, version);
  const advertised = new Map([[2, 25], [11, 4]]);
  const profiles = relayProfiles(h, advertised);
  const expected = new Map([[2, threads], [11, version]]);
  expect(profiles()).toEqual(expected);
  // The next gateway must preserve a lower version from an interior link.
  const outer = await nativeOwner(false, 25, 4);
  expect(relayProfiles(outer, profiles())()).toEqual(expected);
  h.first.disconnect();
  expect(profiles().has(2)).toBe(false);
  expect(advertised.get(2)).toBe(25);
  expect(profiles().has(11)).toBe(false);
  expect(advertised.get(11)).toBe(4);
});

it("settles a known denial without detail when authority changes during the owner lookup", async () => {
  const h = await nativeOwner(true);
  h.owner.threadNamesPort.mockImplementationOnce(async () => {
    h.owner.permissions.portForwarding = false;
    return false;
  });
  await expect(h.open(4500)).rejects.toThrow();
  const [command] = h.declarations;
  const key = declarationKey(command!);
  await expect(h.client.receipt(key)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  h.owner.permissions.portForwarding = true;
  const receipt = await h.client.receipt(key);
  expect([receipt.state, receipt.outcome, receipt.result]).toEqual(["completed", "failed", undefined]);
  expect(await h.client.command(command!)).toEqual(receipt);
  expect(h.owner.threadNamesPort).toHaveBeenCalledOnce();
});

it("keeps an unexpected port lookup failure private and uncertain", async () => {
  const h = await nativeOwner(false);
  h.owner.threadNamesPort.mockRejectedValueOnce(new Error("owner private failure"));
  await expect(h.open(4500)).rejects.toMatchObject({ message: "The owner could not confirm opening this link." });
  const [command] = h.declarations;
  const receipt = await h.client.receipt(declarationKey(command!));
  expect([receipt.state, receipt.outcome, receipt.result]).toEqual(["uncertain", undefined, undefined]);
  expect(await h.client.command(command!)).toEqual(receipt);
  expect(h.owner.threadNamesPort).toHaveBeenCalledOnce();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("uses the gateway's native owner lease for a CONNECT v8 page (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const web = createHttpServer((_request, response) => response.end("native owner"));
  const port = await listen(web);
  const opened = await page(h, port);
  const [service] = await h.owner.services.list({ backend: "codex", threadId: "t" });
  const holders = () => h.owner.services.leaseHolders(service!.serviceId);
  expect(holders()).toEqual(["viewer"]);
  expect(String((await fetchBody(opened.port)).body)).toBe("native owner");
  if (routed) h.phone.close();
  else opened.tunnel.close();
  await vi.waitFor(() => expect(holders()).toEqual([]));
  const ingress = routed ? "gateway" : "viewer";
  for (const command of ["declareLink", "lease", "release"]) {
    expect(h.trace).toContain(ingress + "/owner/command.dispatch/tcp." + command);
  }
  expect(h.trace).toContain(ingress + "/owner/raw");
  expect(h.trace).toContain("owner/" + ingress + "/raw");
  expect(h.trace.join(" ")).not.toMatch(/federation\.envelope|services\.v[12]\./);
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps TCP v2 service discovery without assuming server controls (routed %s)", async routed => {
  const h = await nativeOwner(routed, undefined, 2);
  const { serviceId } = await h.owner.services.advertise(h.target, { name: "web", port: 4500, protocol: "http" });
  await expect(h.watch()).resolves.toMatchObject({ services: [{ serviceId }] });
  await expect(h.stop("42:first")).rejects.toThrow();
  expect(h.listeners).not.toHaveBeenCalled();
  expect(h.signal).not.toHaveBeenCalled();
  expect(h.local.stop).not.toHaveBeenCalled();
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("opens only an advertised localhost port on a pre-declaration TCP v2 owner (routed %s)", async routed => {
  const h = await nativeOwner(routed, 2, 2);
  const web = createHttpServer((_request, response) => response.end("advertised"));
  const port = await listen(web);
  const declare = vi.spyOn(h.owner.services, "declareLink");
  await expect(h.open(port)).rejects.toThrow();
  const { serviceId } = await h.owner.services.advertise(h.target, { name: "web", port, protocol: "http" });
  await expect(h.call(tuple("open", tuple("t", "codex"), "http", "127.0.0.1", port, "owner"))).rejects.toThrow();
  const opened = await page(h, port);
  expect(String((await fetchBody(opened.port)).body)).toBe("advertised");
  expect(h.owner.services.leaseHolders(serviceId)).toEqual(["viewer"]);
  opened.tunnel.close();
  await vi.waitFor(() => expect(h.owner.services.leaseHolders(serviceId)).toEqual([]));
  expect(declare).not.toHaveBeenCalled();
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("refuses to downgrade server control or link admission on an older native owner (routed %s)", async routed => {
  const h = await nativeOwner(routed, 2);
  await expect(h.watch()).resolves.toMatchObject({ services: [] });
  expect(h.listeners).not.toHaveBeenCalled();
  await expect(h.stop("42:first")).rejects.toThrow();
  await expect(h.open(4000)).rejects.toThrow();
  expect(h.local.stop).not.toHaveBeenCalled();
  expect(h.signal).not.toHaveBeenCalled();
  expect(h.rpcFor).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("rechecks native server access after waiting for a fresh process scan (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  await h.watch();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  h.listeners.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return [{ pid: 42, port: 4000, command: "node" }];
  });
  const stopping = h.stop("42:first");
  await started.promise;
  h.owner.caps.splice(h.owner.caps.indexOf("service_forward_v2"), 1);
  finish.resolve();
  await expect(stopping).rejects.toThrow();
  expect(h.signal).not.toHaveBeenCalled();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("cancels a pending native discovery when its viewer leaves (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  h.listeners.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return [];
  });
  const reading = h.watch();
  await started.promise;
  await h.runtime.threadServiceAction(5, { ...h.target, action: "leave" });
  try {
    await expect(reading).resolves.toMatchObject({ cancelled: true });
  } finally {
    finish.resolve();
  }
  expect(h.rpcFor).not.toHaveBeenCalled();
});

it.each([false, true])("refuses a missing native service session before constructing a legacy endpoint (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const hop = routed ? "gateway" : "owner";
  Object.assign(h.runtime, {
    application: { client: () => undefined },
    router: { getConnection: (id: string) => id === hop ? { wireVersion: 3 } : undefined },
    nextHopPeerId: () => hop,
  });
  try {
    await expect(h.watch()).rejects.toThrow();
    await expect(h.open(4000)).rejects.toThrow();
    expect(h.rpcFor).not.toHaveBeenCalled();
  } finally {
    Object.assign(h.runtime, { application: h.viewer.engine, router: undefined });
  }
});

it.each([false, true])("drops a CONNECT page on native ingress loss without resuming its lease (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const web = createHttpServer((_request, response) => response.end("closed"));
  const link = await h.open(await listen(web));
  h.first.revoke();
  h.first.client.close();
  await expect(h.call(tuple("push", link, [tuple(1, Uint8Array.of(1))]))).rejects.toThrow();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("recovers a native server stop receipt without signaling a replacement process (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  await h.watch();
  const key = { owner: "owner", tag: "tcp.stopServer", requestId: randomUUID(), target: { backend: "codex", threadId: "t" } } as const;
  const command = { ...key, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: { serverId: "42:first", port: 4000 } };
  const receipt = await h.client.command(command);
  expect(receipt.outcome).toBe("completed");
  h.process.started = "replacement";
  h.process.running = true;
  h.first.disconnect();
  await h.reconnect();
  const next = h.viewer.engine.client("owner")!;
  expect(await next.receipt(key)).toEqual(receipt);
  expect(await next.command(command)).toEqual(receipt);
  expect(h.signal).toHaveBeenCalledTimes(1);
  expect(h.process.running).toBe(true);
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("caps native discovery at 64 rows and coalesces simultaneous watches (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  h.listeners.mockResolvedValue(Array.from({ length: 80 }, (_, i) => ({ pid: 42, port: 4000 + i, command: "node" })));
  const pages = await Promise.all(Array.from({ length: 30 }, h.watch));
  for (const item of pages) {
    expect(item.servers?.map(server => server.port)).toEqual(Array.from({ length: 64 }, (_, i) => i + 4000));
  }
  expect(h.listeners).toHaveBeenCalledOnce();
  const ingress = routed ? "gateway" : "viewer";
  for (const tag of ["tcp.servers", "tcp.services"]) {
    expect(h.trace.filter(row => row === ingress + "/owner/domain.read/" + tag)).toHaveLength(1);
  }
});

it.each([false, true])("rejects a CONNECT push after native service support is withdrawn (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const web = createHttpServer((_request, response) => response.end("closed"));
  const link = await h.open(await listen(web));
  h.viewer.caps.splice(h.viewer.caps.indexOf("service_forward_v2"), 1);
  await expect(h.call(tuple("push", link, [tuple(1, Uint8Array.of(1))]))).rejects.toThrow();
  expect(h.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("removes only the selected thread's advertised port through its native lease (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const own = await h.owner.services.advertise(h.target, { name: "test", port: 4200, protocol: "http" });
  const other = await h.owner.services.advertise({ backend: "codex", threadId: "elsewhere" }, { name: "other", port: 4200, protocol: "http" });
  const remove = (serviceId: string) => h.runtime.threadServiceAction(5, { ...h.target, action: "remove", serviceId });
  await h.watch();
  await expect(remove(other.serviceId)).rejects.toThrow();
  await expect(remove(own.serviceId)).resolves.toMatchObject({ services: [] });
  expect(await h.owner.services.list({ backend: "codex", threadId: "elsewhere" })).toEqual([other]);
  expect(h.owner.services.leaseHolders(own.serviceId)).toEqual([]);
  expect(h.rpcFor).not.toHaveBeenCalled();
});

it.each([false, true])("does not declare a phone link after peer access changes during owner proof (routed %s)", async routed => {
  const h = await nativeOwner(routed);
  const web = createHttpServer((_request, response) => response.end("unused"));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  h.owner.threadExists.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return true;
  });
  const pending = h.open(await listen(web));
  await started.promise;
  h.owner.caps.splice(h.owner.caps.indexOf("service_forward_v2"), 1);
  finish.resolve();
  await expect(pending).rejects.toThrow();
  expect(await h.owner.services.list(h.target)).toEqual([]);
  expect(h.legacy).not.toHaveBeenCalled();
});
