import fc from "fast-check";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_SERVICE_CAPABILITY, FEDERATION_SERVICE_METHODS as METHODS,
  type ServiceLinkDeclaration, type ServiceThread, type ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import {
  forwardedLinkUrl, namesLoopbackPort, parseServiceLink, serviceForLink, threadNamesLoopbackPort,
} from "../federation/federation-service-links";
import { FederationServiceForwarder } from "../federation/federation-service-forwarder";
import { loopbackPortAnswers } from "../federation/federation-service-socket";
import { FederationServices, registerFederationServices, SERVICE_METHOD_CAPABILITIES } from "../federation/federation-services";

const thread: ServiceThread = { backend: "codex", threadId: "fixture-thread" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function listen(server: Server, host = "127.0.0.1", port = 0): Promise<number> {
  server.listen({ host, port, ipv6Only: host === "::" || host === "::1" });
  await once(server, "listening");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

function owner(options: Partial<ConstructorParameters<typeof FederationServices>[0]> = {}): FederationServices {
  const services = new FederationServices({
    instanceId: "owner", allowForwarding: () => true, threadExists: async (value) => value.threadId === thread.threadId,
    threadNamesPort: async () => true, ...options,
  });
  cleanups.push(() => services.dispose());
  return services;
}

function rpcTo(services: FederationServices, methods?: (method: string) => boolean): FederationRpcEndpoint {
  const capabilities: FederationCapability[] = [FEDERATION_SERVICE_CAPABILITY];
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: SERVICE_METHOD_CAPABILITIES });
  const rpc: FederationRpcEndpoint = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope: (envelope: FederationProtocolEnvelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
  });
  router.registerConnection({ peerId: "viewer", capabilities, sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
  const register = router.registerHandler.bind(router);
  if (methods) router.registerHandler = ((method, handler) => { if (methods(method)) register(method, handler); }) as typeof register;
  registerFederationServices(router, services);
  cleanups.push(() => rpc.rejectAll(new Error("Test complete")));
  return rpc;
}

describe("link parsing", () => {
  it("reads the endpoint of loopback HTTP(S) URLs only", () => {
    expect(parseServiceLink("http://127.0.0.1:43117/")).toEqual({ protocol: "http", host: "127.0.0.1", port: 43117 });
    expect(parseServiceLink("https://app.localhost:8443/a?b#c")).toEqual({ protocol: "https", host: "localhost", port: 8443 });
    expect(parseServiceLink("http://[::1]:3000")).toEqual({ protocol: "http", host: "::1", port: 3000 });
    expect(parseServiceLink("http://localhost/")?.port).toBe(80);
    for (const url of ["http://192.168.1.4:3000/", "http://localhost.example.com:3000/", "file:///tmp/a", "ftp://localhost:3000", "nope", undefined]) {
      expect(parseServiceLink(url), String(url)).toBeUndefined();
    }
  });

  it("changes only the host and port, and opens nothing but loopback", () => {
    const host = fc.constantFrom("localhost", "app.localhost", "127.0.0.1", "[::1]");
    const port = fc.integer({ min: 1024, max: 65535 });
    const rest = fc.tuple(fc.webPath(), fc.webQueryParameters(), fc.webFragments());
    fc.assert(fc.property(fc.constantFrom("http", "https"), host, port, port, rest, (scheme, name, from, to, [path, query, hash]) => {
      const before = new URL(`${scheme}://${name}:${from}${path || "/"}?${query}#${hash}`);
      const after = new URL(forwardedLinkUrl(before.toString(), to));
      expect([after.protocol, after.pathname, after.search, after.hash]).toEqual([before.protocol, before.pathname, before.search, before.hash]);
      expect(parseServiceLink(after.toString())?.port).toBe(to);
      // The listener is IPv4 only, so ::1 is never opened.
      expect(after.hostname).not.toBe("[::1]");
      // An unmoved localhost link stays exactly as the app expects its origin.
      if (from === to && name !== "[::1]") expect(after.toString()).toBe(before.toString());
    }));
  });

  it("finds a port only where a loopback URL spells it out", () => {
    fc.assert(fc.property(fc.integer({ min: 1024, max: 65535 }), fc.integer({ min: 1024, max: 65535 }), (named, asked) => {
      expect(namesLoopbackPort(`Ready: [page](http://localhost:${named}/x)`, asked)).toBe(named === asked);
    }), { examples: [[43117, 4311], [30001, 3000]] });
    expect(namesLoopbackPort("http://10.0.0.4:3000 and port 3000", 3000)).toBe(false);
  });

  // Whatever the viewer would open as this machine's link, the owner must find in the text that shows it.
  it("finds every loopback link the viewer accepts, wherever the text puts it", async () => {
    const before = fc.constantFrom("", " ", "\n", "\t", "\r\n", "(", "[page](", "<", "**", "`", "\"", "Local:", "url=", "\u001b[36m");
    const after = fc.constantFrom("", "\n", ")", "/", "/a?b=1", "?x", "#y", ".", "**", "`", "\"", ">", "\u001b[39m", ":");
    const host = fc.constantFrom("localhost", "LOCALHOST", "my_app.localhost", "127.0.0.1", "[::1]", "[0:0:0:0:0:0:0:1]", "user:pw@localhost", "localhost:\u001b[1m");
    await fc.assert(fc.asyncProperty(before, host, fc.integer({ min: 1024, max: 65535 }), after, async (lead, name, port, tail) => {
      const text = `${lead}http://${name}${name.includes(":\u001b") ? "" : ":"}${port}${tail}`;
      const named = (asked: number) => threadNamesLoopbackPort(asked, {
        readTerminals: async () => [],
        readPage: async () => ({ entries: [{ type: "activity", details: [{ output: text }] }], pagination: { hasPreviousPage: false } }),
      });
      await expect(named(port)).resolves.toBe(true);
      await expect(named(port === 1024 ? 1025 : port - 1)).resolves.toBe(false);
    // Encoded as JSON, the line break used to join the scheme: `\\nhttp://`.
    }), { examples: [["Running at:\n", "localhost", 3000, ""]] });
  });
});

describe("thread evidence", () => {
  const page = (entries: Array<{ type: string; role?: string; text?: string }>, previousCursor?: string) =>
    ({ entries, pagination: { hasPreviousPage: previousCursor !== undefined, previousCursor } });
  const message = (role: string, text: string) => ({ type: "message", role, text });

  it("accepts agent text on an older page and terminal output, never a user message", async () => {
    const pages: Record<string, ReturnType<typeof page>> = {
      latest: page([message("user", "open http://localhost:5000/")], "older"),
      older: page([message("assistant", "Running at http://localhost:4000/")]),
    };
    const sources = {
      readPage: async (before = "latest") => pages[before]!,
      readTerminals: async () => ["  Local: http://localhost:5173/"],
    };
    await expect(threadNamesLoopbackPort(4000, sources)).resolves.toBe(true);
    await expect(threadNamesLoopbackPort(5173, sources)).resolves.toBe(true);
    await expect(threadNamesLoopbackPort(5000, sources)).resolves.toBe(false);
  });

  it("stops after a bounded number of pages and survives unreadable terminals", async () => {
    let reads = 0;
    await expect(threadNamesLoopbackPort(4000, {
      readPage: async () => page([], String(++reads)),
      readTerminals: async () => { throw new Error("closed"); },
    })).resolves.toBe(false);
    expect(reads).toBe(10);
  });
});

describe("owner link declarations", () => {
  const link = (port: number, host: ServiceLinkDeclaration["host"] = "localhost"): ServiceLinkDeclaration =>
    ({ ...thread, protocol: "http", host, port });

  it("refuses without permission, evidence, a listener, or an allowed port, and declares nothing", async () => {
    const port = await listen(createServer());
    const closed = createServer();
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const cases: Array<[FederationServices, ServiceLinkDeclaration, string]> = [
      [owner({ allowForwarding: () => false }), link(port), "Allow port forwarding"],
      // Evidence is checked before the probe, so a refusal never says whether the port is open.
      [owner({ threadNamesPort: async () => false }), link(port), "has not mentioned port"],
      [owner({ threadNamesPort: async () => false }), link(deadPort), "has not mentioned port"],
      [owner({ threadNamesPort: undefined }), link(port), "has not mentioned port"],
      [owner(), link(deadPort), "Nothing is listening"],
      [owner({ blockedPorts: () => [port] }), link(port), "cannot be advertised"],
      [owner(), link(80), "1024 to 65535"],
      [owner(), { ...link(port), host: "10.0.0.1" as never }, "loopback"],
      [owner({ threadExists: async () => false }), link(port), "unavailable"],
      // An archived thread is the reason, whatever its transcript or the port would say.
      [owner({ threadExists: async () => false, threadNamesPort: async () => false }), link(deadPort), "unavailable"],
    ];
    for (const [services, request, message] of cases) {
      await expect(services.declareLink(request)).rejects.toThrow(message);
      await expect(services.list(thread)).resolves.toEqual([]);
    }
  });

  it("finds a localhost server that listens on IPv6 only", async () => {
    const port = await listen(createServer(), "::1");
    await expect(owner().declareLink(link(port))).resolves.toMatchObject({ address: "::1", port });
  });

  it("reuses the agent's declaration instead of renaming it", async () => {
    const services = owner({ threadNamesPort: async () => { throw new Error("not needed"); } });
    const server = createServer();
    const port = await listen(server);
    const declared = await services.advertise(thread, { port, name: "Preview", protocol: "http" });
    await expect(services.declareLink(link(port))).resolves.toEqual(declared);
    // A stopped server says so, instead of forwarding to a dead page.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(services.declareLink(link(port))).rejects.toThrow("Nothing is listening");
  });

  it("leaves a declaration the agent makes during the click alone", async () => {
    const port = await listen(createServer());
    let searched = false;
    let declared: ThreadService | undefined;
    const services: FederationServices = owner({
      threadExists: async () => {
        // The click has found nothing declared and is about to declare the port.
        const due = searched;
        searched = false;
        if (due) declared = await services.advertise(thread, { port, name: "Preview", protocol: "http", ttlSeconds: 60 });
        return true;
      },
      threadNamesPort: async () => { searched = true; return true; },
    });
    const linked = await services.declareLink({ ...link(port), protocol: "https" });
    expect(declared).toBeDefined();
    expect(linked).toEqual(declared);
    await expect(services.list(thread)).resolves.toEqual([declared]);
  });

  it("lets unused links give way at the declaration limit, never one in use", async () => {
    const services = owner();
    const ports = await Promise.all(Array.from({ length: 65 }, () => listen(createServer())));
    const inUse = await services.declareLink(link(ports[0]!));
    await services.lease("viewer", thread, inUse.serviceId);
    for (const port of ports.slice(1)) await services.declareLink(link(port));
    await expect(services.advertise(thread, { port: 4999, name: "Preview", protocol: "http" })).resolves.toMatchObject({ port: 4999 });
    const listed = await services.list(thread);
    expect(listed).toHaveLength(64);
    expect(listed.map((service) => service.serviceId)).toContain(inUse.serviceId);
  });

  it("keeps a link's declaration while a forward renews it, and leaves the agent's expiry alone", async () => {
    let now = 0;
    const port = await listen(createServer());
    const services = owner({ now: () => now });
    const linked = await services.declareLink(link(port));
    const advertised = await services.advertise(thread, { port: 3000, name: "Preview", protocol: "http" });
    const leases = await Promise.all([linked, advertised].map((entry) => services.lease("viewer", thread, entry.serviceId)));
    while (now < 3_590_000) {
      now += 10_000;
      for (const { leaseId } of leases) services.renew("viewer", leaseId);
    }
    now += 20_000;
    expect((await services.list(thread)).map((entry) => entry.serviceId)).toEqual([linked.serviceId]);
    now += 3_600_000;
    await expect(services.list(thread)).resolves.toEqual([]);
  });
});

describe("viewer port choice", () => {
  const service = (port: number): ThreadService => ({
    ...thread, serviceId: "svc", ownerInstanceId: "owner", ownerSessionId: "s", address: "127.0.0.1", port,
    name: "Fixture", description: "", protocol: "http", createdAt: 0, expiresAt: 1e15,
  });
  const connectTo = async (port: number) => {
    const forwarder = new FederationServiceForwarder();
    cleanups.push(() => forwarder.dispose());
    const rpc = { request: async <T>() => ({ leaseId: "lease" }) as T };
    return await forwarder.connect(1, service(port), rpc);
  };

  it("takes the service's own port when nothing here answers on it", async () => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    expect((await connectTo(port)).localPort).toBe(port);
  });

  // A second bind over 0.0.0.0 succeeds on macOS, and ::1 never collides with 127.0.0.1.
  it.each(["127.0.0.1", "0.0.0.0", "::1", "::"])("never shadows a local server on %s", async (host) => {
    const port = await listen(createServer(), host);
    const { localPort } = await connectTo(port);
    expect(localPort).not.toBe(port);
    expect(localPort).toBeGreaterThan(0);
  });
});

it("checks a port without breaking the pipe of a server that writes on connect", async () => {
  const errors: Error[] = [];
  const closed: Array<Promise<unknown>> = [];
  const server = createServer((socket) => {
    socket.on("error", (error) => errors.push(error));
    closed.push(once(socket, "close"));
    setTimeout(() => {
      socket.write("banner\n");
      setTimeout(() => socket.end("ready\n"), 20);
    }, 20);
  }).on("connection", (socket) => { socket.allowHalfOpen = true; });
  const port = await listen(server);
  const connected = once(server, "connection");
  await expect(loopbackPortAnswers("127.0.0.1", port, 1000)).resolves.toBe(true);
  // The client side can hear of the connection first.
  await connected;
  await Promise.all(closed);
  expect(closed).toHaveLength(1);
  expect(errors).toEqual([]);
});

describe("opening a link from another machine's thread", () => {
  function viewer(services: FederationServices, options: { machineId?: string; peerMachineId?: string; methods?: (method: string) => boolean; portForwarding?: boolean } = {}) {
    const runtime = new DesktopFederationRuntime();
    const rpc = rpcTo(services, options.methods);
    const internals = runtime as unknown as Record<string, unknown>;
    internals.localInstanceId = "viewer";
    internals.localHostInfo = options.machineId ? { machineId: options.machineId } : undefined;
    internals.visiblePeers = () => [{
      id: "owner", label: "Fixture Mac", status: "connected", capabilities: [FEDERATION_SERVICE_CAPABILITY],
      host: options.peerMachineId ? { machineId: options.peerMachineId } : undefined,
      receiverPermissions: { remoteShells: false, portForwarding: options.portForwarding ?? true, filePush: false },
    }];
    internals.viewerCapabilitiesFor = () => [FEDERATION_SERVICE_CAPABILITY];
    internals.rpcFor = () => rpc;
    cleanups.push(() => runtime.leaveThreadServices(1));
    const act = (action: "open_link" | "watch" | "leave" | "connect", extra: { url?: string; serviceId?: string; threadId?: string; instanceId?: string } = {}) =>
      runtime.threadServiceAction(1, { action, viewId: `view-${extra.threadId ?? thread.threadId}`, ...thread, instanceId: "owner", ...extra });
    return { runtime, act };
  }
  async function page(): Promise<number> {
    return await listen(createHttpServer((request, response) => response.end(`benign ${request.url}`)));
  }

  it("forwards an unadvertised port and serves the link's own path", async () => {
    const port = await page();
    const { act } = viewer(owner());
    const { linkUrl } = await act("open_link", { url: `http://127.0.0.1:${port}/device?a=1` });
    // The owner is this machine in the test, so its port is taken here.
    expect(new URL(linkUrl!).port).not.toBe(String(port));
    expect(await (await fetch(linkUrl!)).text()).toBe("benign /device?a=1");
    // The thread's Ports bar then lists it, and a second click reuses it.
    const watched = await act("watch");
    expect(watched.services).toMatchObject([{ port, name: `Port ${port}` }]);
    expect(watched.forwards).toHaveLength(1);
    expect((await act("open_link", { url: `http://127.0.0.1:${port}/device?a=1` })).linkUrl).toBe(linkUrl);
  });

  it("opens two links to one port that are clicked together", async () => {
    const port = await page();
    const { act } = viewer(owner());
    const opened = await Promise.all(["a", "b"].map((path) => act("open_link", { url: `http://localhost:${port}/${path}` })));
    expect(await Promise.all(opened.map(async ({ linkUrl }) => await (await fetch(linkUrl!)).text()))).toEqual(["benign /a", "benign /b"]);
    expect(new Set(opened.map(({ linkUrl }) => new URL(linkUrl!).port)).size).toBe(1);
  });

  it("shares one forward between threads that name the same server, until its owner ends it", async () => {
    const port = await page();
    const services = owner({ threadExists: async () => true });
    const { act } = viewer(services);
    const open = async (threadId = thread.threadId) => (await act("open_link", { url: `http://localhost:${port}/`, threadId })).linkUrl!;
    const first = await open();
    expect(await open("other-thread")).toBe(first);
    // Withdrawn at the owner: the old forward is dead before its next renewal, and must not be handed out.
    const [service] = await services.list(thread);
    services.remove(thread, service!.serviceId);
    const next = await open("other-thread");
    expect(await (await fetch(next)).text()).toBe("benign /");
  });

  it("makes room for a new link by ending the longest unused one, and keeps those in use", async () => {
    const { act } = viewer(owner());
    const ports = await Promise.all(Array.from({ length: 18 }, () => page()));
    const open = async (port: number) => (await act("open_link", { url: `http://localhost:${port}/` })).linkUrl!;
    const urls = [await open(ports[0]!)];
    // The oldest is in use: its browser connection stays open.
    const browser = connect(Number(new URL(urls[0]!).port), "127.0.0.1");
    cleanups.push(() => { browser.destroy(); });
    await once(browser, "connect");
    for (const port of ports.slice(1, 16)) urls.push(await open(port));
    for (const port of ports.slice(16)) expect(await (await fetch(await open(port))).text()).toBe("benign /");
    expect(await (await fetch(urls[0]!)).text()).toBe("benign /");
    await expect(fetch(urls[1]!)).rejects.toThrow();
    expect(await (await fetch(urls[15]!)).text()).toBe("benign /");
  });

  it("replaces a forward whose lease the owner ended, though its declaration remains", async () => {
    const port = await page();
    let allowed = true;
    const services = owner({ allowForwarding: () => allowed });
    const { act } = viewer(services);
    const open = async () => (await act("open_link", { url: `http://localhost:${port}/` })).linkUrl!;
    await open();
    // Off and on again: every lease ends, no declaration does.
    allowed = false;
    await services.list(thread);
    allowed = true;
    expect(await (await fetch(await open())).text()).toBe("benign /");
  });

  it("counts a forward as used until its last connection ends", async () => {
    const { act } = viewer(owner());
    const ports = await Promise.all(Array.from({ length: 17 }, () => page()));
    const open = async (port: number) => (await act("open_link", { url: `http://localhost:${port}/` })).linkUrl!;
    const now = vi.spyOn(Date, "now");
    cleanups.push(() => now.mockRestore());
    const start = Date.now();
    let tick = 0;
    now.mockImplementation(() => start + tick);
    const first = await open(ports[0]!);
    const session = connect(Number(new URL(first).port), "127.0.0.1");
    await once(session, "connect");
    for (const port of ports.slice(1, 16)) {
      tick += 1;
      await open(port);
    }
    tick += 1;
    session.destroy();
    await once(session, "close");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await open(ports[16]!);
    expect(await (await fetch(first)).text()).toBe("benign /");
  });

  it("gives a link a live forward when a thread switch ends the Forward Port it joined", async () => {
    const port = await page();
    const services = owner();
    const { act } = viewer(services);
    const { serviceId } = await services.advertise(thread, { port, name: "Preview", protocol: "http" });
    await act("watch");
    const lease = services.lease.bind(services);
    const held = Promise.withResolvers<void>();
    const asked = vi.spyOn(services, "lease").mockImplementationOnce(async (...args) => {
      await held.promise;
      return await lease(...args);
    });
    const forwarded = act("connect", { serviceId });
    const refused = expect(forwarded).rejects.toThrow("changed thread");
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    const link = act("open_link", { url: `http://localhost:${port}/` });
    // The link's own request has answered and it waits for the same forward.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await act("leave");
    held.resolve();
    await refused;
    expect(await (await fetch((await link).linkUrl!)).text()).toBe("benign /");
  });

  it("keeps serving while the window shows another thread, and ends with the window", async () => {
    const port = await page();
    const { act, runtime } = viewer(owner());
    await act("watch");
    const { linkUrl } = await act("open_link", { url: `http://localhost:${port}/` });
    await act("leave");
    await act("watch", { threadId: "other-thread" });
    expect(await (await fetch(linkUrl!)).text()).toBe("benign /");
    runtime.leaveThreadServices(1);
    await expect(fetch(linkUrl!)).rejects.toThrow();
  });

  it("uses an advertised port on an owner that predates link declarations, and says what to do otherwise", async () => {
    const port = await page();
    const services = owner();
    const { act } = viewer(services, { methods: (method) => method !== METHODS.declareLink });
    await expect(act("open_link", { url: `http://127.0.0.1:${port}/` })).rejects.toThrow(`advertise port ${port}`);
    await services.advertise(thread, { port, name: "Preview", protocol: "http" });
    const { linkUrl } = await act("open_link", { url: `http://127.0.0.1:${port}/` });
    expect(await (await fetch(linkUrl!)).text()).toBe("benign /");
  });

  it("opens the link as written when the thread runs on this machine", async () => {
    const services = owner({ threadNamesPort: async () => { throw new Error("not asked"); } });
    const url = "http://localhost:3000/x";
    const sameMachine = viewer(services, { machineId: "mac", peerMachineId: "mac" });
    await expect(sameMachine.act("open_link", { url })).resolves.toEqual({ services: [], forwards: [], linkUrl: url });
    const local = viewer(services);
    await expect(local.act("open_link", { url, instanceId: undefined })).resolves.toEqual({ services: [], forwards: [], linkUrl: url });
  });

  it("refuses other hosts, low ports, and owners with forwarding off before asking the owner", async () => {
    const request = vi.fn();
    const { act, runtime } = viewer(owner(), { portForwarding: false });
    (runtime as unknown as { rpcFor: () => unknown }).rpcFor = () => ({ request });
    await expect(act("open_link", { url: "https://example.com/" })).rejects.toThrow("own machine");
    await expect(act("open_link", { url: "http://localhost/" })).rejects.toThrow("Port 80 cannot be forwarded");
    await expect(act("open_link", { url: "http://localhost:3000/" })).rejects.toThrow("Allow port forwarding");
    expect(request).not.toHaveBeenCalled();
  });
});

it("matches a localhost link to either family and a literal address only to itself", () => {
  const v6 = { port: 3000, address: "::1" } as ThreadService;
  expect(serviceForLink({ host: "localhost", port: 3000 }, [v6])).toBe(v6);
  expect(serviceForLink({ host: "127.0.0.1", port: 3000 }, [v6])).toBeUndefined();
});
