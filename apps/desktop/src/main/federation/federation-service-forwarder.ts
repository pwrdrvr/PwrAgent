import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type {
  ServiceForward,
  ServiceThread,
  ThreadService,
  ServiceExchangeResult,
  ServiceStreamData,
  ServiceStreamOpen,
  ServiceStreamOpened,
} from "@pwragent/shared/contracts/federation-services";
import {
  FEDERATION_SERVICE_METHODS as METHODS,
  FEDERATION_SERVICE_V2_METHODS as V2,
  FEDERATION_SERVICE_V2_NOTIFICATIONS as FRAMES,
} from "@pwragent/shared/contracts/federation-services";
import {
  decodeServiceData, loopbackPortAnswers, readServiceData, waitServiceReadable, writeServiceData, SERVICE_MAX_PEER_STREAMS,
} from "./federation-service-socket";
import {
  ServiceStreamBudget, ServiceStreamEndpoint, ServiceStreamScheduler, SERVICE_STREAM_FRAME_BYTES,
} from "./federation-service-stream";

type OpenTcp = (leaseId: string, port: number, receive: (bytes: Buffer) => Promise<void>, closed: () => void, signal: AbortSignal) =>
  Promise<{ write(bytes: Uint8Array): Promise<void>; close(): Promise<void> } | undefined>;

export type ServiceRpc = {
  request<T>(params: {
    method: string;
    params: unknown;
    timeoutMs?: number | null;
    signal?: AbortSignal;
    singleFlightKey?: string;
  }): Promise<T>;
  /** One-way frames for windowed streams. Without both the forward uses v1 exchanges. */
  notify?(method: string, params: unknown): void | Promise<void>;
  sendServiceData?(frame: ServiceStreamData): void | Promise<void>;
};
type Forward = {
  windowId: number; view: ServiceForward; rpc: ServiceRpc; server: Server;
  abort: AbortController; sockets: Set<Socket>; leaseId?: string;
  renewal?: ReturnType<typeof setInterval>; renewing?: Promise<void>;
  /** Settles when the listener is up or the attempt failed; set as soon as it starts. */
  ready?: Promise<unknown>;
  /** Opened by a link click, not Forward Port: gives way at the limit while nothing uses it. */
  fromLink: boolean; usedAt: number;
  /** 2 while the owner accepts windowed streams; drops to 1 for good on refusal. */
  version: 1 | 2;
  streams: Set<string>;
};
type WindowedStream = { forward: Forward; endpoint: ServiceStreamEndpoint };

function unsupported(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "method_not_found" || code === "capability_denied";
}

const LOCAL_PROBE_MS = 250;
const MAX_FORWARDS = 16;

type ConnectOptions = { streams?: 1 | 2; openTcp?: OpenTcp; fromLink?: boolean };

/**
 * Sign-in callbacks, allowed origins and hot reload name the service's own
 * port, so a forward takes the same one when nothing here answers on it. Both
 * families count: `localhost` reaches a server on ::1 before this listener,
 * and macOS lets 127.0.0.1 bind over a server on every interface.
 */
async function preferredLocalPort(port: number): Promise<number> {
  const taken = await Promise.all([
    loopbackPortAnswers("127.0.0.1", port, LOCAL_PROBE_MS),
    loopbackPortAnswers("::1", port, LOCAL_PROBE_MS),
  ]);
  return taken.includes(true) ? 0 : port;
}

/** Viewer-owned listeners; never binds any interface except literal IPv4 loopback. */
export class FederationServiceForwarder {
  private readonly forwards = new Map<string, Forward>();
  private readonly streams = new Map<string, WindowedStream>();
  /** One per owner, so one owner's transport backpressure never stalls another's streams. */
  private readonly schedulers = new Map<string, ServiceStreamScheduler>();
  private readonly budget: ServiceStreamBudget;

  constructor(private readonly options: {
    /** Windowed streams: per-stream receive window, total receive memory, frame size. */
    streamWindow?: number;
    streamBudgetBytes?: number;
    streamFrameBytes?: number;
  } = {}) {
    this.budget = new ServiceStreamBudget(options.streamBudgetBytes);
  }

  /** Route a windowed-stream frame from owner `peerId`. False when no stream claims it. */
  receiveNotification(peerId: string, method: string, params: unknown): boolean {
    const endpoint = this.receivingEndpoint(peerId, params);
    if (!endpoint) return false;
    const frame = params as Record<string, never>;
    if (method === FRAMES.window) endpoint.receiveWindow(frame);
    else if (method === FRAMES.close) endpoint.receiveClose(frame);
    return true;
  }

  receiveData(peerId: string, frame: ServiceStreamData): boolean {
    const endpoint = this.receivingEndpoint(peerId, frame);
    endpoint?.receiveData(frame);
    return endpoint !== undefined;
  }

  private receivingEndpoint(peerId: string, frame: unknown): ServiceStreamEndpoint | undefined {
    const streamId = (frame as { streamId?: unknown } | undefined)?.streamId;
    const stream = typeof streamId === "string" ? this.streams.get(streamId) : undefined;
    return stream?.forward.view.service.ownerInstanceId === peerId ? stream.endpoint : undefined;
  }

  list(windowId: number, instanceId: string, thread: ServiceThread): ServiceForward[] {
    return [...this.forwards.values()].filter((entry) => entry.windowId === windowId
      && entry.view.service.ownerInstanceId === instanceId
      && entry.view.service.backend === thread.backend && entry.view.service.threadId === thread.threadId)
      .map((entry) => ({ ...entry.view, service: { ...entry.view.service } }));
  }

  /** `streams: 2` asks the owner for windowed streams and falls back to v1 when refused. */
  async connect(windowId: number, service: ThreadService, rpc: ServiceRpc, options: ConnectOptions = {}): Promise<ServiceForward> {
    const mine = [...this.forwards.values()].filter((entry) => entry.windowId === windowId
      && entry.view.service.ownerInstanceId === service.ownerInstanceId);
    // Another thread, or an earlier declaration, can name the same server. Its
    // forward holds the server's own port number here, so a link shares it.
    const existing = mine.find(({ view }) => view.service.serviceId === service.serviceId)
      ?? (options.fromLink ? mine.find(({ view }) => view.service.port === service.port && view.service.address === service.address) : undefined);
    if (existing && !options.fromLink) {
      existing.fromLink = false;
      return await this.reuse(existing);
    }
    if (existing) {
      // The browser opens next, so ask whether the owner still honors the lease,
      // and whether the click that started the forward kept it.
      await existing.ready?.catch(() => undefined);
      await this.renew(existing);
      if (this.forwards.has(existing.view.forwardId)) return await this.reuse(existing);
      return await this.connect(windowId, service, rpc, options);
    }
    if (this.forwards.size >= MAX_FORWARDS) {
      const idle = [...this.forwards.values()].filter((entry) => entry.fromLink && entry.view.localPort > 0 && !entry.sockets.size)
        .sort((left, right) => left.usedAt - right.usedAt)[0];
      if (!idle) throw new Error("Local forwarding limit reached. Stop a forward under Ports, or close its window.");
      this.cleanup(idle);
    }
    const forward = this.createForward(windowId, service, rpc, options);
    const started = this.start(forward, options.openTcp);
    // A second click on the port meanwhile joins this attempt.
    forward.ready = started;
    return await started;
  }

  private async reuse(forward: Forward): Promise<ServiceForward> {
    await forward.ready;
    forward.usedAt = Date.now();
    return { ...forward.view };
  }

  private createForward(windowId: number, service: ThreadService, rpc: ServiceRpc, options: ConnectOptions): Forward {
    const version = options.streams === 2 && rpc.notify && rpc.sendServiceData ? 2 : 1;
    const frameBytes = this.options.streamFrameBytes ?? SERVICE_STREAM_FRAME_BYTES;
    const server = createServer({ allowHalfOpen: true, highWaterMark: version === 2 ? 2 * frameBytes : 32 * 1024, pauseOnConnect: true });
    const forward: Forward = {
      windowId, view: { forwardId: randomUUID(), service, localPort: 0, sentBytes: 0, receivedBytes: 0 },
      rpc, server, abort: new AbortController(), sockets: new Set(), version, streams: new Set(),
      fromLink: options.fromLink === true, usedAt: Date.now(),
    };
    this.forwards.set(forward.view.forwardId, forward);
    return forward;
  }

  private async start(forward: Forward, openTcp?: OpenTcp): Promise<ServiceForward> {
    const { windowId, rpc, server, view: { service } } = forward;
    server.maxConnections = SERVICE_MAX_PEER_STREAMS;
    server.on("connection", (socket) => {
      socket.on("error", () => { /* pump owns the surfaced error and cleanup */ });
      if (forward.abort.signal.aborted || forward.sockets.size >= SERVICE_MAX_PEER_STREAMS) { socket.destroy(); return; }
      forward.sockets.add(socket);
      forward.usedAt = Date.now();
      socket.once("close", () => { forward.usedAt = Date.now(); });
      void this.startStream(forward, socket, openTcp);
    });
    try {
      // Do not abort this request locally: a late lease result must be explicitly
      // released after cancellation, not orphaned until the remote timeout.
      const lease = await rpc.request<{ leaseId: string }>({ method: METHODS.lease, params: {
        backend: service.backend, threadId: service.threadId, serviceId: service.serviceId,
      }, timeoutMs: 5000 });
      forward.leaseId = lease.leaseId;
      if (forward.abort.signal.aborted) throw new Error("Forwarding was cancelled.");
      const listen = (port: number) => new Promise<void>((resolve, reject) => {
        const finish = (error?: Error): void => {
          server.off("error", failed);
          forward.abort.signal.removeEventListener("abort", cancelled);
          if (error) reject(error);
          else resolve();
        };
        const failed = (error: Error): void => finish(error);
        const cancelled = (): void => finish(new Error("Forwarding was cancelled."));
        server.once("error", failed);
        forward.abort.signal.addEventListener("abort", cancelled, { once: true });
        server.listen({ host: "127.0.0.1", port, exclusive: true }, () => finish());
      });
      const preferred = await preferredLocalPort(service.port);
      if (forward.abort.signal.aborted) throw new Error("Forwarding was cancelled.");
      try {
        await listen(preferred);
      } catch (error) {
        // Bound without answering, or reserved by the system: any free port still reaches the service.
        if (!preferred || forward.abort.signal.aborted) throw error;
        await listen(0);
      }
      if (forward.abort.signal.aborted) throw new Error("Forwarding was cancelled.");
      server.on("error", () => this.disconnect(windowId, forward.view.forwardId));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Local service listener is unavailable.");
      forward.view.localPort = address.port;
      if (service.protocol !== "tcp") forward.view.url = `${service.protocol}://127.0.0.1:${address.port}/`;
      forward.renewal = setInterval(() => { void this.renew(forward); }, 10_000);
      forward.renewal.unref();
      return { ...forward.view };
    } catch (error) {
      this.cleanup(forward);
      throw error;
    }
  }

  disconnect(windowId: number, forwardId: string): void {
    const forward = this.forwards.get(forwardId);
    if (!forward) return;
    if (forward.windowId !== windowId) throw new Error("Forward belongs to another window.");
    this.cleanup(forward);
  }

  leave(windowId: number): void {
    for (const forward of this.forwards.values()) if (forward.windowId === windowId) this.cleanup(forward);
  }
  disconnectPeer(instanceId: string): void {
    for (const forward of this.forwards.values()) if (forward.view.service.ownerInstanceId === instanceId) this.cleanup(forward);
    this.schedulers.delete(instanceId);
  }

  private scheduler(ownerInstanceId: string): ServiceStreamScheduler {
    let scheduler = this.schedulers.get(ownerInstanceId);
    if (!scheduler) this.schedulers.set(ownerInstanceId, scheduler = new ServiceStreamScheduler());
    return scheduler;
  }
  dispose(): void { for (const forward of this.forwards.values()) this.cleanup(forward); }

  private cleanup(forward: Forward): void {
    this.forwards.delete(forward.view.forwardId);
    clearInterval(forward.renewal);
    forward.abort.abort();
    for (const socket of forward.sockets) socket.destroy();
    forward.server.close();
    if (forward.leaseId) {
      const leaseId = forward.leaseId;
      forward.leaseId = undefined;
      void forward.rpc.request({ method: METHODS.release, params: { leaseId }, timeoutMs: 3000 }).catch(() => undefined);
    }
  }

  private renew(forward: Forward): Promise<void> {
    return forward.renewing ??= this.requestRenewal(forward).finally(() => { forward.renewing = undefined; });
  }

  private async requestRenewal(forward: Forward): Promise<void> {
    if (forward.abort.signal.aborted) return;
    try {
      if (forward.version === 2) {
        try {
          // Naming the live streams keeps idle ones open and lets the owner reap leaks.
          await forward.rpc.request({ method: V2.renew, params: { leaseId: forward.leaseId, streamIds: [...forward.streams] },
            timeoutMs: 5000, signal: forward.abort.signal, singleFlightKey: `${V2.renew}:${forward.leaseId}` });
          return;
        } catch (error) {
          if (!unsupported(error)) throw error;
        }
      }
      await forward.rpc.request({ method: METHODS.renew, params: { leaseId: forward.leaseId }, timeoutMs: 5000,
        signal: forward.abort.signal, singleFlightKey: `${METHODS.renew}:${forward.leaseId}` });
    } catch { this.cleanup(forward); }
  }

  private async startStream(forward: Forward, socket: Socket, openTcp?: OpenTcp) {
    const { leaseId, view } = forward;
    if (openTcp && leaseId) {
      // Socket failure must interrupt even a write waiting for relay credit.
      const lifetime = new AbortController();
      const interrupt = () => lifetime.abort();
      socket.once("error", interrupt);
      socket.once("close", interrupt);
      try {
        const stream = await openTcp(leaseId, view.service.port, async bytes => {
          await writeServiceData(socket, bytes, false);
          view.receivedBytes += bytes.length;
          view.error = undefined;
        }, () => socket.destroy(), lifetime.signal);
        if (stream) {
          try {
            if (socket.destroyed || forward.abort.signal.aborted) {
              interrupt();
              return;
            }
            for await (const chunk of socket) {
              await stream.write(chunk);
              view.sentBytes += chunk.length;
            }
            if (!lifetime.signal.aborted) await stream.close();
          } finally {
            forward.sockets.delete(socket);
            socket.destroy();
          }
          return;
        }
      } catch (error) {
        interrupt();
        if (!forward.abort.signal.aborted) view.error = error instanceof Error ? error.message : "Service connection failed.";
        forward.sockets.delete(socket);
        socket.destroy();
        return;
      } finally {
        socket.off("error", interrupt);
        socket.off("close", interrupt);
      }
    }
    // Only an unsupported carrier can hand the still-paused socket to v2/v1.
    if (forward.abort.signal.aborted || socket.destroyed) {
      forward.sockets.delete(socket);
      return;
    }
    if (forward.version === 2) await this.pumpWindowed(forward, socket);
    else await this.pump(forward, socket);
  }

  /** Windowed stream: frames flow as credit allows, with no exchange per chunk. */
  private async pumpWindowed(forward: Forward, socket: Socket): Promise<void> {
    const streamId = randomUUID();
    const endpoint = new ServiceStreamEndpoint({
      streamId, socket, scheduler: this.scheduler(forward.view.service.ownerInstanceId), budget: this.budget,
      window: this.options.streamWindow, frameBytes: this.options.streamFrameBytes,
      send: forward.rpc.notify!.bind(forward.rpc),
      sendData: forward.rpc.sendServiceData!.bind(forward.rpc),
      onTransfer: (sent, received) => {
        forward.view.sentBytes += sent;
        forward.view.receivedBytes += received;
        if (received) forward.view.error = undefined;
      },
      onClosed: (error) => {
        this.streams.delete(streamId);
        forward.streams.delete(streamId);
        forward.sockets.delete(socket);
        if (error && !forward.abort.signal.aborted) forward.view.error = error;
      },
    });
    // Register first: the owner may push data before its open result arrives.
    this.streams.set(streamId, { forward, endpoint });
    forward.streams.add(streamId);
    try {
      const params: ServiceStreamOpen = { leaseId: forward.leaseId!, streamId, window: endpoint.initialWindow, frameBytes: endpoint.frameBytes };
      const opened = await forward.rpc.request<ServiceStreamOpened>({ method: V2.open, params, timeoutMs: 6000 });
      if (!opened || typeof opened !== "object") throw new Error("Invalid service stream response.");
      endpoint.start(opened.window, opened.frameBytes);
    } catch (error) {
      if (unsupported(error) && !endpoint.isClosed && !forward.abort.signal.aborted) {
        // An older owner or gateway: carry this socket and every later one on v1.
        forward.version = 1;
        endpoint.detach();
        this.streams.delete(streamId);
        forward.streams.delete(streamId);
        await this.pump(forward, socket);
        return;
      }
      if (!endpoint.isClosed && !forward.abort.signal.aborted) {
        forward.view.error = error instanceof Error ? error.message : "Service connection failed.";
      }
      endpoint.abort(forward.view.error ?? "Service connection cancelled.");
    }
  }

  private async pump(forward: Forward, socket: Socket): Promise<void> {
    let streamId: string | undefined;
    let seq = 0;
    const abort = new AbortController();
    const cancel = (): void => { abort.abort(); };
    socket.once("close", cancel);
    forward.abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      const opened = await forward.rpc.request<{ streamId: string }>({ method: METHODS.open,
        params: { leaseId: forward.leaseId }, timeoutMs: 6000 });
      streamId = opened.streamId;
      let remoteFin = false;
      let ownerWritable: boolean = true;
      let writing = false;
      let flushed: Promise<void> | undefined;
      let finSent = false;
      let writeError: unknown;
      while (!abort.signal.aborted) {
        if (writeError) throw writeError;
        // A pending local write withholds receive credit. With nothing to upload
        // either, the exchange would carry nothing: wait for the write or local data.
        // Without owner credit, keep polling: that is how the credit comes back.
        const uploadPending = socket.readableLength > 0 || (socket.readableEnded && !finSent);
        if (flushed && ownerWritable && !uploadPending && !socket.destroyed) {
          await waitServiceReadable(socket, 50, flushed);
          continue;
        }
        const data: Buffer = ownerWritable ? readServiceData(socket) : Buffer.alloc(0);
        const fin: boolean = ownerWritable && socket.readableEnded;
        const result: ServiceExchangeResult = await forward.rpc.request<ServiceExchangeResult>({ method: METHODS.exchange,
          params: { streamId, seq, data: data.toString("base64"), fin, receive: !writing }, timeoutMs: 10_000, signal: abort.signal });
        if (result.seq !== seq || typeof result.fin !== "boolean" || typeof result.writable !== "boolean" || (remoteFin && !result.fin)) throw new Error("Invalid service response sequence.");
        const received = decodeServiceData(result.data);
        if (remoteFin && received.length) throw new Error("Service sent data after FIN.");
        if (received.length || (result.fin && !socket.writableEnded && !writing)) {
          if (writing) throw new Error("Service exceeded viewer receive credit.");
          writing = true;
          flushed = writeServiceData(socket, received, result.fin)
            .catch((error: unknown) => { writeError = error; })
            .finally(() => { writing = false; flushed = undefined; });
        }
        if (received.length) forward.view.error = undefined;
        forward.view.sentBytes += data.length;
        forward.view.receivedBytes += received.length;
        finSent ||= fin;
        remoteFin = result.fin;
        const creditReturned = result.writable && !ownerWritable;
        ownerWritable = result.writable;
        seq += 1;
        if (fin && remoteFin && !writing) break;
        // Even an ended remote readable must not cause an idle busy loop. Returned
        // write credit is progress: the next exchange can carry the queued upload.
        if (!data.length && !received.length && !creditReturned) await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
    } catch (error) {
      if (!abort.signal.aborted) forward.view.error = error instanceof Error ? error.message : "Service connection failed.";
    } finally {
      socket.off("close", cancel);
      forward.abort.signal.removeEventListener("abort", cancel);
      forward.sockets.delete(socket);
      socket.destroy();
      if (streamId) void forward.rpc.request({ method: METHODS.close, params: { streamId }, timeoutMs: 3000 }).catch(() => undefined);
    }
  }
}
