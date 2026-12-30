import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import type {
  AdvertiseServiceArgs,
  ServiceLinkDeclaration,
  ServiceThread,
  ThreadService,
  ServiceExchange,
  ServiceExchangeResult,
  ServiceStreamData,
  ServiceStreamOpen,
  ServiceStreamOpened,
  ServiceStreamRenew,
  ThreadServer,
} from "@pwragent/shared/contracts/federation-services";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_SERVICE_METHODS,
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_V2_CAPABILITY,
  FEDERATION_SERVICE_V2_METHODS,
  FEDERATION_SERVICE_V2_NOTIFICATIONS,
} from "@pwragent/shared/contracts/federation-services";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { FederationRouter } from "./federation-router";
import { SERVICE_MIN_PORT, serviceForLink } from "./federation-service-links";
import type { ThreadServers } from "./thread-servers";
import {
  decodeServiceData, loopbackPortAnswers, readServiceData, waitServiceFlushed, waitServiceReadable, writeServiceData,
  SERVICE_CHUNK_BYTES, SERVICE_LEASE_MS, SERVICE_MAX_STREAMS, SERVICE_MAX_PEER_STREAMS,
} from "./federation-service-socket";
import {
  isServiceStreamSize, ServiceStreamBudget, ServiceStreamEndpoint, ServiceStreamScheduler,
  SERVICE_STREAM_FRAME_BYTES, SERVICE_STREAM_MAX_FRAME_BYTES, SERVICE_STREAM_MAX_WINDOW_BYTES,
} from "./federation-service-stream";

const forwardingDisabled = "Port forwarding is disabled on the owning machine. Enable Allow port forwarding in its Federation settings.";

/** Only decisions made before the first probe can supply a native refusal reason. */
export class ServiceLinkRefusal extends Error {
  constructor(reason: "forwarding_disabled");
  constructor(reason: "port_unmentioned" | "forwarding_disabled", port: number);
  constructor(readonly reason: "port_unmentioned" | "forwarding_disabled", port?: number) {
    super(reason === "forwarding_disabled" ? forwardingDisabled
      : `This thread has not mentioned port ${port}. Ask its agent to advertise the port, then use Ports.`);
  }
}

export const SERVICE_METHOD_CAPABILITIES = {
  ...Object.fromEntries(Object.values(FEDERATION_SERVICE_METHODS).map((method) => [method, FEDERATION_SERVICE_CAPABILITY])),
  ...Object.fromEntries(Object.values(FEDERATION_SERVICE_V2_METHODS).map((method) => [method, FEDERATION_SERVICE_V2_CAPABILITY])),
} as Record<string, FederationCapability>;

/** One-way windowed-stream frames to a peer. A promise is transport backpressure. */
export type ServiceStreamLink = {
  notify(peerId: string, method: string, params: unknown): void | Promise<void>;
  sendData(peerId: string, frame: ServiceStreamData): void | Promise<void>;
};
/** Receives windowed-stream frames; false when no stream of that peer has the id. */
export type ServiceStreamReceiver = {
  receiveNotification(peerId: string, method: string, params: unknown): boolean;
  receiveData(peerId: string, frame: ServiceStreamData): boolean;
};

/** How long a declaration made from a link outlives its last live forward. */
const LINK_TTL_SECONDS = 3600;
const LINK_PROBE_MS = 2000;
const MAX_SERVICES = 64;

type Inventory = {
  thread: ServiceThread;
  endpoints: Map<string, { service: ThreadService; revision: number }>;
};

function endpoint(address: ThreadService["address"], port: number): string {
  return address + ":" + port;
}

type Lease = { leaseId: string; peerId: string; service: ThreadService; expiresAt: number };
type Stream = {
  streamId: string; lease: Lease; socket: Socket; seq: number; busy: boolean;
  touchedAt: number; writing: boolean; flushed?: Promise<void>; error?: string;
  /** Windowed streams only; absent while the service connection opens. */
  windowed?: boolean; endpoint?: ServiceStreamEndpoint;
};

export function serviceThread(value: unknown): ServiceThread {
  const input = value as Partial<ServiceThread> | undefined;
  if (!input || (typeof input.backend !== "string" || !isAppServerBackendKind(input.backend)) || typeof input.threadId !== "string"
    || !input.threadId.trim() || input.threadId.length > 256) throw new Error("Invalid service thread.");
  return { backend: input.backend, threadId: input.threadId };
}

export function parseServiceAdvertisement(value: unknown): AdvertiseServiceArgs {
  const input = value as AdvertiseServiceArgs;
  if (!input || typeof input !== "object"
    || Object.keys(input).some((key) => !["port", "name", "protocol", "address", "description", "ttlSeconds"].includes(key))
    || !Number.isInteger(input.port) || input.port < SERVICE_MIN_PORT || input.port > 65535
    || typeof input.name !== "string" || !input.name.trim() || input.name.length > 80
    || !["http", "https", "tcp"].includes(input.protocol)
    || (input.address !== undefined && input.address !== "127.0.0.1" && input.address !== "::1")
    || (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 240))
    || (input.ttlSeconds !== undefined && (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 86400))) {
    throw new Error("Declare a named HTTP, HTTPS, or TCP service on literal loopback port 1024–65535; expiry must be 60–86400 seconds.");
  }
  return input;
}

function sameThread(left: ServiceThread, right: ServiceThread): boolean {
  return left.backend === right.backend && left.threadId === right.threadId;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 128) throw new Error("Invalid service identifier.");
  return value;
}

function scheduleReap(reap: () => Promise<void>) {
  const timer = setInterval(() => { void reap(); }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Owner-side allowlist. No persistent state, DNS resolution, or agent-controlled destination in tunnel RPCs. */
export class FederationServices {
  private readonly services = new Map<string, ThreadService>();
  private readonly inventories = new Map<string, Inventory>();
  private revision = 0;
  // An early wake after removal or renewal is harmless. Ordinary reads skip
  // the global expiry scan until at least one declaration could have expired.
  private nextServiceExpiry = Infinity;
  /** Declared from a link, not by the agent: a live forward keeps these from expiring. */
  private readonly linkServices = new Set<string>();
  private readonly leases = new Map<string, Lease>();
  private readonly leasesByService = new Map<string, Set<Lease>>();
  private readonly streams = new Map<string, Stream>();
  private readonly sessionId = randomUUID();
  private readonly stopReaping: () => void;
  private nextQuantumAt = 0;
  private disposed = false;
  private checking = false;
  private nextThreadCheckAt = 0;
  private link?: ServiceStreamLink;
  /** One per viewer, so one viewer's transport backpressure never stalls another's streams. */
  private readonly schedulers = new Map<string, ServiceStreamScheduler>();
  private readonly budget: ServiceStreamBudget;

  constructor(private readonly options: {
    instanceId: string;
    allowForwarding: () => boolean;
    threadExists: (thread: ServiceThread) => Promise<boolean>;
    now?: () => number;
    scheduleReap?: typeof scheduleReap;
    blockedPorts?: () => readonly number[];
    /** Whether the thread's agent or terminals named this loopback port. */
    threadNamesPort?: (thread: ServiceThread, port: number) => Promise<boolean>;
    /** Servers the thread's processes run, for peers to list and stop. */
    servers?: Pick<ThreadServers, "list" | "stop">;
    /** Windowed streams: per-stream receive window, total receive memory, frame size. */
    streamWindow?: number;
    streamBudgetBytes?: number;
    streamFrameBytes?: number;
  }) {
    this.budget = new ServiceStreamBudget(options.streamBudgetBytes);
    this.stopReaping = (options.scheduleReap ?? scheduleReap)(() => this.reap());
  }

  /** Enables windowed streams; frames to viewers leave through `link`. */
  setStreamLink(link: ServiceStreamLink): void { this.link = link; }

  async advertise(threadInput: ServiceThread, argsInput: AdvertiseServiceArgs): Promise<ThreadService> {
    const thread = serviceThread(threadInput);
    const args = parseServiceAdvertisement(argsInput);
    this.assertThread(await this.options.threadExists(thread));
    const record = this.declare(thread, args);
    // The agent's own expiry governs a port it declares.
    this.linkServices.delete(record.serviceId);
    return record;
  }

  /** Takes the awaited answer, so nothing can end this owner between the check and `declare`. */
  private assertThread(exists: boolean): void {
    if (!exists || this.disposed) throw new Error("Service thread is unavailable.");
  }

  private threadKey({ backend, threadId }: { backend: string; threadId: string }) {
    return JSON.stringify([backend, threadId]);
  }

  protected declaredThreads(serviceId?: string): ServiceThread[] {
    if (serviceId !== undefined) {
      const service = this.services.get(serviceId);
      return service ? [serviceThread(service)] : [];
    }
    return Array.from(this.inventories.values(), ({ thread }) => ({ ...thread }));
  }

  protected hasDeclarations(thread: { backend: string; threadId: string }) {
    return this.inventories.has(this.threadKey(thread));
  }

  /** The only place a declaration starts, from an agent or a link. Synchronous: callers rely on no gap. */
  private declare(thread: ServiceThread, args: AdvertiseServiceArgs): ThreadService {
    if (this.options.blockedPorts?.().includes(args.port)) throw new Error("Federation control ports cannot be advertised.");
    const address = args.address ?? "127.0.0.1";
    const key = this.threadKey(thread);
    const location = endpoint(address, args.port);
    const previous = this.inventories.get(key)?.endpoints.get(location)?.service;
    if (!previous && this.services.size >= MAX_SERVICES) {
      // An unused link declaration gives way: the next click makes it again.
      const unused = [...this.linkServices].find((serviceId) => !this.leasesByService.has(serviceId));
      const service = unused === undefined ? undefined : this.services.get(unused);
      if (!service) throw new Error("Service declaration limit reached.");
      this.remove(service, service.serviceId);
    }
    if (previous && previous.protocol !== args.protocol) this.remove(thread, previous.serviceId);
    const record: ThreadService = {
      ...thread, serviceId: previous?.protocol === args.protocol ? previous.serviceId : randomUUID(),
      ownerInstanceId: this.options.instanceId, ownerSessionId: this.sessionId,
      address, port: args.port, name: args.name.trim(), description: args.description ?? "",
      protocol: args.protocol, createdAt: previous?.createdAt ?? this.now(),
      expiresAt: this.now() + (args.ttlSeconds ?? 3600) * 1000,
    };
    this.services.set(record.serviceId, record);
    this.nextServiceExpiry = Math.min(this.nextServiceExpiry, record.expiresAt);
    // Replacement or eviction may have removed this thread's last declaration.
    const inventory: Inventory = this.inventories.get(key) ?? { thread, endpoints: new Map() };
    inventory.endpoints.set(location, { service: record, revision: ++this.revision });
    this.inventories.set(key, inventory);
    return { ...record };
  }

  /**
   * Declare the port of a loopback link the thread shows, so a viewer's click
   * can forward it. The viewer names only the endpoint: this owner checks that
   * its thread named the port, before a probe could reveal what listens here.
   */
  async declareLink(input: ServiceLinkDeclaration, recheck?: () => void): Promise<ThreadService> {
    if (!this.options.allowForwarding()) {
      this.revokeForwards();
      throw new ServiceLinkRefusal("forwarding_disabled");
    }
    const thread = serviceThread(input);
    const { port, protocol, host } = input;
    if (!Number.isInteger(port) || port < SERVICE_MIN_PORT || port > 65535
      || (protocol !== "http" && protocol !== "https")
      || (host !== "localhost" && host !== "127.0.0.1" && host !== "::1")) {
      throw new Error("Only HTTP and HTTPS links to a loopback port from 1024 to 65535 can be forwarded.");
    }
    this.assertThread(await this.options.threadExists(thread));
    const existing = serviceForLink({ host, port }, await this.list(thread));
    if (!existing && !await this.options.threadNamesPort?.(thread, port)) {
      throw new ServiceLinkRefusal("port_unmentioned", port);
    }
    // A declared port may have stopped, or moved to the other family, since.
    const candidates = new Set<ThreadService["address"]>(existing ? [existing.address] : []);
    for (const candidate of host === "localhost" ? ["127.0.0.1", "::1"] as const : [host]) candidates.add(candidate);
    let address: ThreadService["address"] | undefined;
    for (const candidate of candidates) {
      recheck?.();
      if (await loopbackPortAnswers(candidate, port, LINK_PROBE_MS)) {
        address = candidate;
        break;
      }
    }
    if (!address) throw new Error(`Nothing is listening on port ${port}. The server may have stopped.`);
    this.assertThread(await this.options.threadExists(thread));
    this.assertForwardingAllowed();
    recheck?.();
    this.prune();
    // No await from here on: the agent, or another click, may have declared the
    // port meanwhile, and a link must not rename or withdraw that declaration.
    const declared = this.inventories.get(this.threadKey(thread))?.endpoints.get(endpoint(address, port))?.service;
    if (declared) return { ...declared };
    const service = this.declare(thread, {
      port, protocol, address, name: `Port ${port}`, description: "Opened from a link in this thread.", ttlSeconds: LINK_TTL_SECONDS,
    });
    this.linkServices.add(service.serviceId);
    return service;
  }

  /** For a peer. It learns of ports nobody declared only while it may forward them. */
  async listServers(threadInput: ServiceThread): Promise<ThreadServer[]> {
    const thread = serviceThread(threadInput);
    if (!this.options.servers || !this.options.allowForwarding()) return [];
    const servers = await this.options.servers.list(thread);
    // An empty inventory must not scan provider history.
    return servers.length && await this.options.threadExists(thread) ? servers : [];
  }

  /** For a peer: end one of the thread's servers. */
  async stopServer(threadInput: ServiceThread, serverId: string, port: number, recheck?: () => void): Promise<void> {
    this.assertForwardingAllowed();
    const thread = serviceThread(threadInput);
    this.assertThread(await this.options.threadExists(thread));
    this.assertForwardingAllowed();
    if (!this.options.servers) throw new Error("This machine cannot stop servers.");
    if (!recheck) return this.options.servers.stop(thread, id(serverId), port);
    recheck();
    await this.options.servers.stop(thread, id(serverId), port, () => {
      this.assertForwardingAllowed();
      recheck();
    });
  }

  private async checkInventory(inventory: Inventory): Promise<boolean> {
    // A negative answer only covers declarations present when the probe began.
    // Re-advertising an endpoint can reuse its service ID even within one clock tick.
    const revision = this.revision;
    if (await this.options.threadExists(inventory.thread)) return true;
    for (const entry of inventory.endpoints.values()) {
      if (entry.revision <= revision) this.remove(inventory.thread, entry.service.serviceId);
    }
    return false;
  }

  async list(threadInput: ServiceThread, serviceId?: string): Promise<ThreadService[]> {
    const thread = serviceThread(threadInput);
    this.prune();
    const key = this.threadKey(thread);
    let inventory = this.inventories.get(key);
    while (inventory) {
      const present = await this.checkInventory(inventory);
      this.prune();
      const current = this.inventories.get(key);
      if (serviceId !== undefined) {
        if (!present || current !== inventory) return [];
        const service = this.services.get(serviceId);
        return service && sameThread(service, thread) ? [{ ...service }] : [];
      }
      if (present && current === inventory) {
        return Array.from(inventory.endpoints.values(), ({ service }) => ({ ...service }));
      }
      // Polls disconnect missing forwards. Check any replacement or declarations
      // that survived a stale negative probe before reporting absence.
      inventory = current;
    }
    return [];
  }

  remove(threadInput: ServiceThread, serviceId: string): void {
    const thread = serviceThread(threadInput);
    const service = this.services.get(id(serviceId));
    if (!service) return;
    if (!sameThread(service, thread)) throw new Error("Service does not belong to this thread.");
    this.services.delete(serviceId);
    const key = this.threadKey(thread);
    const inventory = this.inventories.get(key)!;
    inventory.endpoints.delete(endpoint(service.address, service.port));
    if (!inventory.endpoints.size) this.inventories.delete(key);
    this.linkServices.delete(serviceId);
    for (const lease of [...(this.leasesByService.get(serviceId) ?? [])]) this.release(lease.peerId, lease.leaseId);
  }

  async lease(peerId: string, thread: ServiceThread, serviceId: string): Promise<{ leaseId: string }> {
    this.assertForwardingAllowed();
    const [listed] = await this.list(thread, id(serviceId));
    this.assertForwardingAllowed();
    // The declaration can be removed or renewed after list resolves.
    const service = this.services.get(serviceId);
    if (!listed || !service || service.expiresAt <= this.now()) {
      throw new Error("Service is no longer advertised.");
    }
    if (this.leases.size >= 64 || [...this.leases.values()].filter((entry) => entry.peerId === peerId).length >= 16) {
      throw new Error("Service forwarding lease limit reached.");
    }
    const leaseId = randomUUID();
    const record: Lease = { leaseId, service, peerId, expiresAt: this.now() + SERVICE_LEASE_MS };
    this.leases.set(leaseId, record);
    let serviceLeases = this.leasesByService.get(service.serviceId);
    if (!serviceLeases) this.leasesByService.set(service.serviceId, serviceLeases = new Set());
    serviceLeases.add(record);
    return { leaseId };
  }

  /** Distinct peers that currently hold a lease on the service. */
  leaseHolders(serviceId: string): string[] {
    const serviceLeases = this.leasesByService.get(serviceId);
    if (!serviceLeases?.size) return [];
    const now = this.now();
    const holders = new Set<string>();
    for (const lease of serviceLeases) {
      if (lease.expiresAt > now) holders.add(lease.peerId);
    }
    return [...holders];
  }

  /** Revalidate the exact grant without extending its lifetime. */
  ownsLease(peerId: string, leaseId: string, serviceId: string, port: number): boolean {
    if (!this.options.allowForwarding()) {
      this.revokeForwards();
      return false;
    }
    const lease = this.liveLease(peerId, leaseId);
    return lease?.service.serviceId === serviceId && lease.service.port === port;
  }

  renew(peerId: string, leaseId: string): void {
    const lease = this.getLease(peerId, leaseId);
    lease.expiresAt = this.now() + SERVICE_LEASE_MS;
    const { serviceId } = lease.service;
    const service = this.linkServices.has(serviceId) ? this.services.get(serviceId) : undefined;
    if (service) {
      service.expiresAt = this.now() + LINK_TTL_SECONDS * 1000;
      this.nextServiceExpiry = Math.min(this.nextServiceExpiry, service.expiresAt);
    }
  }

  release(peerId: string, leaseId: string): void {
    const lease = this.leases.get(id(leaseId));
    if (!lease) return;
    if (lease.peerId !== peerId) throw new Error("Service lease belongs to another viewer.");
    this.leases.delete(leaseId);
    const serviceLeases = this.leasesByService.get(lease.service.serviceId);
    if (serviceLeases) {
      serviceLeases.delete(lease);
      if (!serviceLeases.size) this.leasesByService.delete(lease.service.serviceId);
    }
    for (const stream of this.streams.values()) {
      if (stream.lease === lease) this.close(peerId, stream.streamId, "Service forwarding permission expired or was revoked.");
    }
  }

  async open(peerId: string, leaseId: string): Promise<{ streamId: string }> {
    const lease = this.getLease(peerId, leaseId);
    this.assertStreamCapacity(peerId);
    const socket = new Socket({ allowHalfOpen: true });
    const stream: Stream = { streamId: randomUUID(), lease, socket, seq: 0, busy: false, writing: false, touchedAt: this.now() };
    this.streams.set(stream.streamId, stream);
    socket.on("error", () => { stream.error = "Service connection failed or stopped."; });
    await this.connect(peerId, stream);
    return { streamId: stream.streamId };
  }

  async openRaw(peerId: string, leaseId: string, port: number) {
    const lease = this.getLease(peerId, leaseId);
    if (lease.service.port !== port) throw new Error("Mismatched service port");
    const { streamId } = await this.open(peerId, leaseId);
    const stream = this.getStream(peerId, streamId);
    return {
      socket: stream.socket,
      check: () => { this.getStream(peerId, streamId).touchedAt = this.now(); },
      close: () => this.close(peerId, streamId),
    };
  }

  /** Open a windowed stream under the viewer's stream id and start pushing service output. */
  async openStream(peerId: string, input: ServiceStreamOpen): Promise<ServiceStreamOpened> {
    const link = this.link;
    if (!link) throw new Error("Windowed service streams are unavailable.");
    const lease = this.getLease(peerId, id(input.leaseId));
    const streamId = id(input.streamId);
    if (!isServiceStreamSize(input.window, SERVICE_STREAM_MAX_WINDOW_BYTES)
      || !isServiceStreamSize(input.frameBytes, SERVICE_STREAM_MAX_FRAME_BYTES) || input.frameBytes < 1024) {
      throw new Error("Invalid service stream parameters.");
    }
    if (this.streams.has(streamId)) throw new Error("Service stream already exists.");
    this.assertStreamCapacity(peerId);
    const frameBytes = Math.min(this.options.streamFrameBytes ?? SERVICE_STREAM_FRAME_BYTES, SERVICE_STREAM_MAX_FRAME_BYTES);
    const socket = new Socket({ allowHalfOpen: true });
    const stream: Stream = { streamId, lease, socket, seq: 0, busy: false, writing: false, touchedAt: this.now(), windowed: true };
    this.streams.set(streamId, stream);
    socket.on("error", () => { stream.error = "Service connection failed or stopped."; });
    await this.connect(peerId, stream);
    const endpoint = new ServiceStreamEndpoint({
      streamId, socket, scheduler: this.scheduler(peerId), budget: this.budget, frameBytes, window: this.options.streamWindow,
      send: (method, params) => link.notify(peerId, method, params),
      sendData: (frame) => link.sendData(peerId, frame),
      authorize: () => { this.getLease(peerId, lease.leaseId); },
      onClosed: () => { if (this.streams.get(streamId) === stream) this.streams.delete(streamId); },
    });
    stream.endpoint = endpoint;
    endpoint.start(input.window, input.frameBytes);
    return { window: endpoint.initialWindow, frameBytes: endpoint.frameBytes };
  }

  /** Renew the lease and keep its named windowed streams from idle reaping. */
  renewStreams(peerId: string, input: ServiceStreamRenew): void {
    const leaseId = id(input.leaseId);
    if (!Array.isArray(input.streamIds) || input.streamIds.length > SERVICE_MAX_PEER_STREAMS * 16) throw new Error("Invalid service stream list.");
    // Validate everything before the lease or any stream changes.
    const streamIds = input.streamIds.map(id);
    this.renew(peerId, leaseId);
    for (const streamId of streamIds) {
      const stream = this.streams.get(streamId);
      if (stream?.lease.leaseId === leaseId) stream.touchedAt = this.now();
    }
  }

  /**
   * Route a windowed-stream frame from `peerId`. Returns false when no stream of
   * that peer has the id, so a viewer-side receiver may claim it.
   */
  receiveNotification(peerId: string, method: string, params: unknown): boolean {
    const endpoint = this.receivingEndpoint(peerId, params);
    if (endpoint === false) return false;
    const frame = params as Record<string, never>;
    if (method === FEDERATION_SERVICE_V2_NOTIFICATIONS.window) endpoint?.receiveWindow(frame);
    else if (method === FEDERATION_SERVICE_V2_NOTIFICATIONS.close) endpoint?.receiveClose(frame);
    return true;
  }

  /** Route a windowed-stream data frame from `peerId`, as `receiveNotification` does. */
  receiveData(peerId: string, frame: ServiceStreamData): boolean {
    const endpoint = this.receivingEndpoint(peerId, frame);
    if (endpoint === false) return false;
    endpoint?.receiveData(frame);
    return true;
  }

  /** False when the frame is not for this owner; undefined when it closed the stream. */
  private receivingEndpoint(peerId: string, frame: unknown): ServiceStreamEndpoint | false | undefined {
    const streamId = (frame as { streamId?: unknown } | undefined)?.streamId;
    if (typeof streamId !== "string") return false;
    const stream = this.streams.get(streamId);
    if (!stream?.windowed || stream.lease.peerId !== peerId) return false;
    try { this.getLease(peerId, stream.lease.leaseId); }
    catch (error) { this.close(peerId, streamId, error instanceof Error ? error.message : undefined); return undefined; }
    // Only a cancellation can precede the open result.
    if (!stream.endpoint) { this.close(peerId, streamId); return undefined; }
    stream.touchedAt = this.now();
    return stream.endpoint;
  }

  private scheduler(peerId: string): ServiceStreamScheduler {
    let scheduler = this.schedulers.get(peerId);
    if (!scheduler) this.schedulers.set(peerId, scheduler = new ServiceStreamScheduler());
    return scheduler;
  }

  private assertStreamCapacity(peerId: string): void {
    if (this.streams.size >= SERVICE_MAX_STREAMS
      || [...this.streams.values()].filter((entry) => entry.lease.peerId === peerId).length >= SERVICE_MAX_PEER_STREAMS) {
      throw new Error("Service stream limit reached.");
    }
  }

  private async connect(peerId: string, stream: Stream): Promise<void> {
    const { lease, socket } = stream;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { socket.destroy(); reject(new Error("Service connection timed out.")); }, 5000);
        const cleanup = (): void => { clearTimeout(timer); socket.off("connect", connected); socket.off("error", failed); socket.off("close", closed); };
        const connected = (): void => {
          cleanup();
          if (socket.remoteAddress !== lease.service.address) { socket.destroy(); reject(new Error("Service target was not the declared loopback address.")); }
          else resolve();
        };
        const failed = (): void => { cleanup(); reject(new Error("Service is not accepting connections.")); };
        const closed = (): void => { cleanup(); reject(new Error("Service connection cancelled.")); };
        socket.once("connect", connected); socket.once("error", failed); socket.once("close", closed);
        socket.connect({ host: lease.service.address, port: lease.service.port, family: lease.service.address === "::1" ? 6 : 4 });
      });
      this.getLease(peerId, lease.leaseId);
      if (this.streams.get(stream.streamId) !== stream) throw new Error("Service connection cancelled.");
    } catch (error) {
      this.close(peerId, stream.streamId);
      throw error;
    }
  }

  async exchange(peerId: string, input: ServiceExchange): Promise<ServiceExchangeResult> {
    const stream = this.getStream(peerId, input.streamId);
    if (stream.windowed) throw new Error("Service stream uses windowed frames.");
    if (stream.busy) throw new Error("Concurrent service exchanges are forbidden.");
    stream.busy = true;
    try {
      if (input.seq !== stream.seq || !Number.isSafeInteger(input.seq) || typeof input.fin !== "boolean" || typeof input.receive !== "boolean") {
        throw new Error("Invalid service exchange sequence.");
      }
      const bytes = decodeServiceData(input.data);
      // One reservation per live stream. A global 4ms quantum bounds service traffic
      // to ~4 MiB/s in either direction and yields to control-plane tasks.
      const at = Math.max(Date.now(), this.nextQuantumAt);
      this.nextQuantumAt = at + 4;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.max(1, at - Date.now())));
      this.getLease(peerId, stream.lease.leaseId);
      if (stream.error) throw new Error(stream.error);
      const wrote = bytes.length > 0 || (input.fin && !stream.socket.writableEnded);
      if (wrote) {
        if (stream.writing) throw new Error("Service write credit exceeded.");
        stream.writing = true;
        // Independent directional credit prevents full-duplex deadlocks: keep
        // draining the opposite direction while a socket write is blocked.
        stream.flushed = writeServiceData(stream.socket, bytes, input.fin)
          .catch(() => { stream.error = "Service socket write failed or stalled."; })
          .finally(() => { stream.writing = false; stream.flushed = undefined; });
      }
      // After a full chunk the viewer has more to send, and a poll during an earlier
      // write is waiting for write credit: both return once the write flushes. A
      // partial chunk or FIN drained the viewer's buffer: long-poll for the reply.
      const flushWakes = bytes.length === SERVICE_CHUNK_BYTES || !wrote;
      if (input.receive) await waitServiceReadable(stream.socket, 50, flushWakes ? stream.flushed : undefined);
      // Without receive credit there is nothing to read, but a full chunk should
      // still report its flush so the viewer can send the next one.
      else if (flushWakes && stream.flushed) await waitServiceFlushed(stream.flushed);
      this.getLease(peerId, stream.lease.leaseId);
      if (stream.error) throw new Error(stream.error);
      const data = input.receive ? readServiceData(stream.socket) : Buffer.alloc(0);
      const fin = stream.socket.readableEnded;
      stream.seq += 1;
      stream.touchedAt = this.now();
      return { seq: input.seq, data: data.toString("base64"), fin, writable: !stream.writing };
    } catch (error) {
      this.close(peerId, stream.streamId);
      throw error;
    } finally { stream.busy = false; }
  }

  close(peerId: string, streamId: string, error = "Service stream closed."): void {
    const stream = this.streams.get(id(streamId));
    if (!stream) return;
    if (stream.lease.peerId !== peerId) throw new Error("Service stream belongs to another viewer.");
    this.streams.delete(streamId);
    // A windowed stream tells its viewer why; a v1 viewer learns on its next exchange.
    if (stream.endpoint) stream.endpoint.abort(error);
    else stream.socket.destroy();
  }

  disconnect(peerId: string): void {
    for (const lease of this.leases.values()) if (lease.peerId === peerId) this.release(peerId, lease.leaseId);
    this.schedulers.delete(peerId);
  }

  dispose(): void {
    this.disposed = true;
    this.stopReaping();
    for (const lease of this.leases.values()) this.release(lease.peerId, lease.leaseId);
    this.leasesByService.clear();
    this.linkServices.clear();
    this.services.clear();
    this.inventories.clear();
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private revokeForwards(): void {
    for (const lease of this.leases.values()) this.release(lease.peerId, lease.leaseId);
  }
  private assertForwardingAllowed(): void {
    if (this.options.allowForwarding()) return;
    this.revokeForwards();
    throw new Error(forwardingDisabled);
  }
  private liveLease(peerId: string, leaseId: string): Lease | undefined {
    const lease = this.leases.get(id(leaseId));
    const now = this.now();
    if (lease && lease.peerId === peerId && lease.expiresAt > now
      && (this.services.get(lease.service.serviceId)?.expiresAt ?? 0) > now) return lease;
  }
  private getLease(peerId: string, leaseId: string): Lease {
    this.assertForwardingAllowed();
    const lease = this.liveLease(peerId, leaseId);
    if (!lease) throw new Error("Service forwarding permission expired or was revoked.");
    return lease;
  }
  private getStream(peerId: string, streamId: string): Stream {
    const stream = this.streams.get(id(streamId));
    if (!stream) throw new Error("Service stream is closed.");
    this.getLease(peerId, stream.lease.leaseId);
    return stream;
  }
  private prune(): void {
    if (this.leases.size > 0 && !this.options.allowForwarding()) this.revokeForwards();
    const now = this.now();
    if (this.nextServiceExpiry <= now) {
      this.nextServiceExpiry = Infinity;
      for (const service of this.services.values()) {
        if (service.expiresAt <= now) this.remove(service, service.serviceId);
        else this.nextServiceExpiry = Math.min(this.nextServiceExpiry, service.expiresAt);
      }
    }
    for (const lease of this.leases.values()) if (lease.expiresAt <= this.now()) this.release(lease.peerId, lease.leaseId);
    for (const stream of this.streams.values()) {
      if (stream.touchedAt + SERVICE_LEASE_MS <= this.now()) this.close(stream.lease.peerId, stream.streamId, "Service stream was idle.");
    }
  }
  private async reap(): Promise<void> {
    this.prune();
    if (this.checking || this.now() < this.nextThreadCheckAt) return;
    this.nextThreadCheckAt = this.now() + 10_000;
    this.checking = true;
    try {
      for (const inventory of [...this.inventories.values()]) {
        if (!inventory.endpoints.size || this.disposed) continue;
        try { await this.checkInventory(inventory); }
        catch { /* A transient lookup failure leaves only this thread for the next sweep. */ }
      }
    } finally { this.checking = false; }
  }
}

/**
 * Serve v1 always. With `link`, also serve windowed streams and route their
 * frames: to this owner's streams first, then to `viewer`, this instance's
 * forwarder, for streams it opened on other owners.
 */
export function registerFederationServices(router: FederationRouter, service: FederationServices, options: {
  link?: ServiceStreamLink;
  viewer?: ServiceStreamReceiver;
} = {}): void {
  if (options.link) {
    service.setStreamLink(options.link);
    router.registerHandler(FEDERATION_SERVICE_V2_METHODS.open, (envelope) =>
      service.openStream(id(envelope.sourceInstanceId), envelope.params as ServiceStreamOpen));
    router.registerHandler(FEDERATION_SERVICE_V2_METHODS.renew, (envelope) =>
      service.renewStreams(id(envelope.sourceInstanceId), envelope.params as ServiceStreamRenew));
  }
  if (options.link || options.viewer) {
    for (const method of Object.values(FEDERATION_SERVICE_V2_NOTIFICATIONS)) {
      router.registerNotificationHandler(method, (envelope) => {
        const peerId = envelope.sourceInstanceId;
        if (typeof peerId !== "string") return;
        if (!service.receiveNotification(peerId, method, envelope.params)) options.viewer?.receiveNotification(peerId, method, envelope.params);
      });
    }
    router.registerServiceDataHandler((envelope) => {
      const peerId = envelope.sourceInstanceId;
      if (typeof peerId !== "string") return;
      if (!service.receiveData(peerId, envelope)) options.viewer?.receiveData(peerId, envelope);
    });
  }
  for (const [action, method] of Object.entries(FEDERATION_SERVICE_METHODS)) {
    router.registerHandler(method, (envelope) => {
      const peerId = id(envelope.sourceInstanceId);
      const args = envelope.params as Record<string, unknown>;
      if (!args || typeof args !== "object") throw new Error("Invalid service request.");
      switch (action) {
        case "list": return service.list(serviceThread(args));
        case "declareLink": return service.declareLink(args as ServiceLinkDeclaration);
        case "listServers": return service.listServers(serviceThread(args));
        case "stopServer": return service.stopServer(serviceThread(args), id(args.serverId), Number(args.port));
        case "remove": return service.remove(serviceThread(args), id(args.serviceId));
        case "lease": return service.lease(peerId, serviceThread(args), id(args.serviceId));
        case "renew": return service.renew(peerId, id(args.leaseId));
        case "release": return service.release(peerId, id(args.leaseId));
        case "open": return service.open(peerId, id(args.leaseId));
        case "exchange": return service.exchange(peerId, args as ServiceExchange);
        case "close": return service.close(peerId, id(args.streamId));
      }
    });
  }
}
