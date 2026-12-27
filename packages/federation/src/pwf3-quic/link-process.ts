import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { connect as connectSocket, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { exporterLabel } from "../pwf3-crypto/exporter-auth";
import { laneCount, type LaneLink } from "./carrier";

// Client for `pwr-link` stdio contract version 1 (pwrdrvr/dormer). The process
// owns UDP, NAT traversal and QUIC. It never sees the long-term identity key:
// it gets a certificate made for one link, and the carrier authenticates the
// peer over the TLS exporter it reports.
const maxLine = 64 * 1024;
export const maxSignalBytes = 6 * 1024;
const maxSignals = 64;
const helloMs = 5000;
const closeMs = 2000;
const alpn = "pwragent-fed/3-exp";
// Control and calls go first. Bulk data yields to everything.
const streamPriorities = [40, 30, 20, 25, 0];

export type LinkRole = "dial" | "listen";
export type PathPolicy = "any" | "direct" | "relay";
export type VpnPreference = "avoid" | "prefer";
export type CloseReason = "local" | "peer" | "expired" | "no-path" | "peer-identity" | "path-lost" | "protocol" | "internal";
const reasons: readonly string[] = ["local", "peer", "expired", "no-path", "peer-identity", "path-lost", "protocol", "internal"];

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface LinkPath {
  kind: "direct-lan" | "direct-wan" | "turn-udp";
  /** Reported by newer versions, and only when the path leaves through a VPN tunnel. */
  vpn?: true;
  rttMs: number;
  mtu: number;
  changes: number;
}

export interface LinkStats {
  udpTxBytes: number;
  udpRxBytes: number;
  udpTxDatagrams: number;
  udpRxDatagrams: number;
  lostPackets: number;
  rttMs: number;
  cwnd: number;
  cpuMs?: number;
}

/** Carries opaque setup messages between the two peers, in order. */
export interface SignalChannel {
  send(payload: Uint8Array): void;
  /** One listener per link. Messages that arrive before it are kept. */
  listen(receive: (payload: Uint8Array) => void): void;
  /** Aborts when the channel can no longer deliver. */
  signal: AbortSignal;
}

export interface LinkOptions {
  /** Executable and leading arguments. */
  command: readonly [string, ...string[]];
  role: LinkRole;
  channel: SignalChannel;
  /** One for each lane unless the caller has its own use for them. */
  streams?: number;
  iceServers?: readonly IceServer[];
  pathPolicy?: PathPolicy;
  vpnPreference?: VpnPreference;
  timeoutMs?: number;
  expiresAtMs?: number;
  /** Same-machine tests only. */
  loopback?: boolean;
}

export interface Link extends LaneLink {
  readonly path: LinkPath;
  onPath(listener: (path: LinkPath) => void): void;
  stats(): Promise<LinkStats>;
  closed: Promise<CloseReason>;
}

export class LinkError extends Error {
  constructor(readonly reason: CloseReason | "aborted" | "unavailable") {
    super("Native QUIC link failed: " + reason);
  }
}

type Json = Record<string, unknown>;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

/** Validates the first `hello` line and extracts optional contract capabilities. */
export function parseHelloFeatures(message: Json): { supportsVpnPreference: boolean } | undefined {
  const { features } = message;
  if (message.type !== "hello" || message.v !== 1 || !Array.isArray(features)
    || !features.includes("streams") || !features.includes("exporter")) return undefined;
  return { supportsVpnPreference: features.includes("vpn-preference") };
}

/** Builds the `start` message, gating optional fields on advertised `hello` features. */
export function buildStartMessage(
  options: Pick<LinkOptions, "role" | "streams" | "iceServers" | "pathPolicy" | "vpnPreference" | "timeoutMs" | "expiresAtMs" | "loopback">,
  params: { certPkcs8: string; peerPin: string; supportsVpnPreference: boolean },
): Json {
  return {
    v: 1,
    type: "start",
    role: options.role,
    alpn,
    exporterLabel,
    streams: options.streams ?? laneCount,
    // The program refuses a list of another length.
    streamPriorities: streamPriorities.slice(0, options.streams ?? laneCount),
    timeoutMs: options.timeoutMs ?? 15000,
    certPkcs8: params.certPkcs8,
    peerPin: params.peerPin,
    iceServers: options.iceServers ?? [],
    pathPolicy: options.pathPolicy ?? "any",
    ...(params.supportsVpnPreference && { vpnPreference: options.vpnPreference ?? "avoid" }),
    ...(options.expiresAtMs !== undefined && { expiresAtMs: options.expiresAtMs }),
    ...(options.loopback && { loopback: true }),
  };
}

/**
 * Splits a stream of chunks into `\n`-delimited lines with O(n) buffer copying
 * and strict per-line byte bounds (including oversized single-chunk lines).
 * Stops immediately once `stop()` is called or a line exceeds `maxBytes`.
 */
export function createLineReader(
  maxBytes: number,
  onLine: (text: string) => void,
  onOverflow: () => void,
) {
  let chunks: Buffer[] = [];
  let buffered = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    chunks = [];
    buffered = 0;
  };

  const push = (chunk: Buffer) => {
    if (stopped || !chunk.length) return;
    let offset = 0;
    while (!stopped && offset < chunk.length) {
      const nl = chunk.indexOf(10, offset);
      if (nl < 0) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        buffered += tail.length;
        if (buffered > maxBytes) {
          stop();
          onOverflow();
          return;
        }
        chunks.push(tail);
        return;
      }
      const part = chunk.subarray(offset, nl);
      const lineLength = buffered + part.length;
      if (lineLength > maxBytes) {
        stop();
        onOverflow();
        return;
      }
      const text = chunks.length === 0
        ? part.toString()
        : Buffer.concat([...chunks, part], lineLength).toString();
      chunks = [];
      buffered = 0;
      offset = nl + 1;
      onLine(text);
    }
  };

  return { push, stop };
}

function parsePath(value: unknown): LinkPath {
  const path = value as Json | undefined;
  const kind = path?.kind;
  if (kind !== "direct-lan" && kind !== "direct-wan" && kind !== "turn-udp") throw new LinkError("protocol");
  return {
    kind, ...(path!.vpn === true && { vpn: true }),
    rttMs: number(path!.rttMs), mtu: number(path!.mtu), changes: number(path!.changes),
  };
}

function bytes(value: unknown, size: number) {
  const data = typeof value === "string" ? Buffer.from(value, "base64url") : Buffer.alloc(0);
  if (data.length !== size) throw new LinkError("protocol");
  return data;
}

// The process chooses the address. Accept only a local one.
function localAddress(value: unknown) {
  const { unix, tcp } = (value ?? {}) as Json;
  if (typeof unix === "string" && isAbsolute(unix)) return { path: unix };
  const port = typeof tcp === "string" ? Number(/^127\.0\.0\.1:(\d{1,5})$/.exec(tcp)?.[1]) : NaN;
  if (!(port > 0 && port <= 65535)) throw new LinkError("protocol");
  return { host: "127.0.0.1", port };
}

function openStreams(address: ReturnType<typeof localAddress>, token: Buffer, count: number, signal: AbortSignal) {
  return Promise.all(Array.from({ length: count }, (_, index) => new Promise<Socket>((resolve, reject) => {
    const socket = connectSocket(address);
    const fail = () => {
      socket.destroy();
      reject(new LinkError("internal"));
    };
    socket.setNoDelay(true);
    socket.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
    socket.once("connect", () => {
      signal.removeEventListener("abort", fail);
      socket.off("error", fail);
      // The carrier attaches its own listener. An early loss must not throw.
      socket.on("error", () => {});
      socket.write(Buffer.concat([token, Buffer.from([index])]));
      resolve(socket);
    });
    if (signal.aborted) fail();
  })));
}

const pinTag = 1;
const signalTag = 2;

/**
 * Start one link and wait for its first path. Each side first sends the pin of
 * its one-use certificate, then relays the process's own messages. Neither is
 * trusted: a rendezvous that swaps pins fails the exporter proof.
 */
export async function openLink(options: LinkOptions, signal: AbortSignal): Promise<Link> {
  const { channel, timeoutMs = 15000 } = options;
  const lifetime = AbortSignal.any([signal, channel.signal]);
  if (lifetime.aborted) throw new LinkError("aborted");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pin = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest();

  const [file, ...args] = options.command;
  const child = spawn(file, args, {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    cwd: tmpdir(),
    // Nothing from this process's environment belongs in a network helper.
    env: { TMPDIR: tmpdir(), ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }) },
  });

  // Without a process there can be no pipes either, such as when no file can be opened.
  if (child.pid === undefined) {
    child.on("error", () => {});
    throw new LinkError("unavailable");
  }

  let settleClosed!: (reason: CloseReason) => void;
  const closed = new Promise<CloseReason>(resolve => { settleClosed = resolve; });
  let connect!: (message: Json) => void;
  let refuse!: (error: LinkError) => void;
  const connected = new Promise<Json>((resolve, reject) => {
    connect = resolve;
    refuse = reject;
  });
  void connected.catch(() => {});
  let path: LinkPath | undefined;
  let reason: CloseReason | undefined;
  let hello = false;
  let supportsVpnPreference = false;
  let started = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  let received = 0;
  let sent = 0;
  let nextStats = 1;
  const pathListeners = new Set<(path: LinkPath) => void>();
  const stats = new Map<number, { resolve: (value: LinkStats) => void; reject: (error: Error) => void }>();
  let sockets: Socket[] = [];
  const setup = new AbortController();

  const write = (message: Json) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n");
  };
  const close = () => {
    if (kill) return;
    write({ type: "close" });
    child.stdin.end();
    kill = setTimeout(() => child.kill("SIGKILL"), closeMs);
    kill.unref();
  };
  const fail = (cause: CloseReason) => {
    reader.stop();
    reason ??= cause;
    refuse(new LinkError(reason));
    close();
  };
  const reader = createLineReader(
    maxLine,
    text => {
      try {
        const message: unknown = JSON.parse(text);
        if (!message || typeof message !== "object") throw new LinkError("protocol");
        handle(message as Json);
      } catch {
        fail("protocol");
      }
    },
    () => fail("protocol"),
  );
  const helloTimer = setTimeout(() => fail("internal"), helloMs);

  child.stdin.on("error", () => {});
  child.once("error", () => {
    refuse(new LinkError("unavailable"));
    finish();
  });
  child.once("close", () => finish());

  function finish() {
    clearTimeout(helloTimer);
    clearTimeout(kill);
    lifetime.removeEventListener("abort", abort);
    reason ??= "internal";
    refuse(new LinkError(reason));
    setup.abort();
    for (const { reject } of stats.values()) reject(new LinkError(reason));
    stats.clear();
    for (const socket of sockets) socket.destroy();
    settleClosed(reason);
  }

  function abort() {
    refuse(new LinkError("aborted"));
    close();
  }
  // The channel only carries setup. A live link outlasts it.
  lifetime.addEventListener("abort", abort, { once: true });

  function start(peerPin: Uint8Array) {
    if (started || peerPin.length !== 32) return fail("protocol");
    started = true;
    write(buildStartMessage({ ...options, timeoutMs }, {
      certPkcs8: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
      peerPin: Buffer.from(peerPin).toString("base64url"),
      supportsVpnPreference,
    }));
  }

  function handle(message: Json) {
    if (reason || (kill && message.type !== "closed")) return;
    if (!hello) {
      const parsed = parseHelloFeatures(message);
      if (!parsed) return fail("protocol");
      supportsVpnPreference = parsed.supportsVpnPreference;
      hello = true;
      clearTimeout(helloTimer);
      // Hold the peer's messages until the process can take them.
      channel.listen(payload => {
        if (kill) return;
        if (payload[0] === pinTag) return start(payload.subarray(1));
        if (payload[0] !== signalTag || !started || payload.length > maxSignalBytes + 1 || ++received > maxSignals) {
          return fail("protocol");
        }
        write({ type: "signal", payload: Buffer.from(payload.subarray(1)).toString("base64url") });
      });
      channel.send(Buffer.concat([Buffer.from([pinTag]), pin]));
      return;
    }
    switch (message.type) {
      case "signal": {
        const payload = typeof message.payload === "string" ? Buffer.from(message.payload, "base64url") : Buffer.alloc(0);
        if (!payload.length || payload.length > maxSignalBytes || ++sent > maxSignals) return fail("protocol");
        if (!channel.signal.aborted) channel.send(Buffer.concat([Buffer.from([signalTag]), payload]));
        break;
      }
      case "connected":
        path = parsePath(message.path);
        connect(message);
        break;
      case "path":
        path = parsePath(message.path);
        for (const listener of pathListeners) listener(path);
        break;
      case "stats": {
        const waiting = stats.get(number(message.id));
        stats.delete(number(message.id));
        waiting?.resolve({
          udpTxBytes: number(message.udpTxBytes), udpRxBytes: number(message.udpRxBytes),
          udpTxDatagrams: number(message.udpTxDatagrams), udpRxDatagrams: number(message.udpRxDatagrams),
          lostPackets: number(message.lostPackets), rttMs: number(message.rttMs), cwnd: number(message.cwnd),
          ...(typeof message.cpuMs === "number" && { cpuMs: message.cpuMs }),
        });
        break;
      }
      case "closed":
        reason ??= typeof message.reason === "string" && reasons.includes(message.reason)
          ? message.reason as CloseReason : "internal";
        // The process should exit now. This also ends one that does not.
        fail(reason);
        break;
      default:
        // Later contract versions may add lines. A non-fatal error is one.
        break;
    }
  }

  child.stdout.on("data", (chunk: Buffer) => reader.push(chunk));

  try {
    const ready = await connected;
    const exporter = bytes(ready.exporter, 32);
    const deadline = AbortSignal.any([setup.signal, AbortSignal.timeout(helloMs)]);
    sockets = await openStreams(localAddress(ready.socket), bytes(ready.token, 32), options.streams ?? laneCount, deadline);
    if (reason || kill || signal.aborted) throw new LinkError(reason ?? "aborted");
    lifetime.removeEventListener("abort", abort);
    signal.addEventListener("abort", close, { once: true });
    void closed.then(() => signal.removeEventListener("abort", close));
    return {
      streams: sockets, exporter, closed, close,
      get path() { return path!; },
      onPath: listener => void pathListeners.add(listener),
      stats() {
        const id = nextStats++;
        return new Promise((resolve, reject) => {
          if (kill || reason) return reject(new LinkError(reason ?? "local"));
          stats.set(id, { resolve, reject });
          write({ type: "stats", id });
        });
      },
    };
  } catch (error) {
    close();
    // Leave no process behind a failed attempt.
    await closed;
    throw error instanceof LinkError ? error : new LinkError("protocol");
  }
}
