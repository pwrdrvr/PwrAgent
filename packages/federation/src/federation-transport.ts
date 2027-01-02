import { describeIngress, isLoopbackAddress } from "./ingress";
import {
  directHostHeaderMatches,
  isTailnetPeerIp,
  serveHostHeaderMatches,
  stripIpv4MappedPrefix,
} from "@pwragent/shared/contracts/phone-route";
import { outerSocketAgent } from "./outer-socket-agent";
import { createConnectRoute, federationSocketPath, type ConnectHostOptions } from "./pwf3-transport/connect-host";
import type { createRoutes } from "./pwf3-transport/gateway";
import type {
  FederationConnectionVia,
  FederationPeerRole,
  FederationReceiverPermissions,
} from "@pwragent/shared/contracts/federation";
import { federationTrafficCaptureUntil, recordFederationTraffic } from "./observability";
import http from "node:http";
import net from "node:net";
import { CloudflareOriginProbes } from "./cloudflare-origin-probes";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type {
  FederationActiveConnection,
  FederationCapability,
  FederationHostInfo,
  FederationInstanceId,
  FederationInstanceRole,
  FederationProtocolEnvelope,
  FederationSessionId,
} from "@pwragent/shared/contracts/federation";
import { getMainLogger } from "./observability";
import {
  FEDERATION_CAPABILITIES,
  FEDERATION_PROTOCOL_VERSION,
  FEDERATION_TRANSPORT_VERSION,
  filterKnownFederationCapabilities,
  isFederationInstanceId,
} from "@pwragent/shared/contracts/federation";
import {
  authenticateFederationReconnect,
  buildFederationGatewayAcceptedMessage,
  buildFederationGatewayChallengeMessage,
  buildFederationProofMessage,
  completeFederationEnrollment,
} from "./federation-enrollment";
import {
  signFederationMessage,
  verifyFederationMessageSignature,
} from "./federation-identity";
import {
  NoiseIKHandshake,
  type NoiseKeyPair,
  type NoiseTransport,
} from "./federation-noise";
import type { Pwf3ThreadFilePolicy } from "./federation-router";
import {
  FederationOutboundQueue,
  type FederationEnvelopeSendCallbacks,
} from "./federation-outbound-queue";
export {
  FederationOutboundQueue,
  type FederationEnvelopeSendCallbacks,
  type FederationEnvelopeSendResult,
  type FederationOutboundQueueSocket,
} from "./federation-outbound-queue";
import {
  PAIRING_CLOSED_HEADER,
  PAIRING_CLOSED_HEADER_VALUE,
  PAIRING_MAX_BODY_BYTES,
  type FederationPairingSessions,
  type PairingHttpResponse,
} from "./federation-pairing";
import {
  decodeFederationFramePayload,
  encodeFederationFramePayload,
  FEDERATION_BROTLI_CAPABILITY,
  FEDERATION_MAX_DECODED_FRAME_BYTES,
  FederationFrameCompressionError,
} from "./federation-frame-codec";
import {
  federationFailure,
  type FederationRedactedFailure,
} from "./federation-redaction";
import { FederationSessionRegistry } from "./federation-session-state";
import type { FederationStore } from "./federation-store";
import { describeLargeBackendEvent, describeLargeThreadReadResult, FederationEnvelopeDiagnostics } from "./federation-envelope-diagnostics";

type EnvelopeDiagnosticsContext = {
  diagnostics: FederationEnvelopeDiagnostics;
  peerId: string;
  instanceLabel?: (id: string) => string | undefined;
};

/** Always-on history must not invoke the runtime's database-backed label resolver. */
function envelopeMetadataFields(envelope: FederationProtocolEnvelope, context?: EnvelopeDiagnosticsContext) {
  return {
    ...(context?.diagnostics ?? new FederationEnvelopeDiagnostics()).describe(envelope),
    peerId: context?.peerId,
  };
}

function envelopeLabelFields(envelope: FederationProtocolEnvelope, context?: EnvelopeDiagnosticsContext) {
  return {
    sourceInstanceLabel: context?.instanceLabel?.(envelope.sourceInstanceId),
    targetInstanceLabel: envelope.targetInstanceId ? context?.instanceLabel?.(envelope.targetInstanceId) : undefined,
    peerLabel: context?.instanceLabel?.(context.peerId),
  };
}

function envelopeLogFields(envelope: FederationProtocolEnvelope, context?: EnvelopeDiagnosticsContext) {
  return { ...envelopeMetadataFields(envelope, context), ...envelopeLabelFields(envelope, context) };
}

function observeReceivedEnvelope(envelope: FederationProtocolEnvelope, byteCount: number, context: EnvelopeDiagnosticsContext) {
  context.diagnostics.observe(envelope);
  const fields = { byteCount, dataByteCount: envelopeDataBytes.get(envelope), ...envelopeMetadataFields(envelope, context) };
  recordFederationTraffic("received", fields);
  const captureUntil = federationTrafficCaptureUntil();
  if (captureUntil || byteCount >= FEDERATION_LARGE_FRAME_LOG_BYTES) {
    log.info(captureUntil ? "federation captured frame received" : "large federation frame received", {
      ...fields,
      ...envelopeLabelFields(envelope, context),
      ...describeLargeThreadReadResult(envelope),
      ...describeLargeBackendEvent(envelope),
    });
  }
}

const log = getMainLogger("pwragent:federation-transport");
const FEDERATION_NOISE_TRANSPORT = "noise_ik_25519_aesgcm_sha256";

/**
 * Application close code sent to a connection evicted because the same
 * peer instance id authenticated again. Clients use it to distinguish
 * "another process is using my identity" from a network drop — the
 * signature of a cloned profile state.db (duplicate instance id + key)
 * kicking its sibling in a loop.
 */
export const FEDERATION_CLOSE_REPLACED_CODE = 4001;
/** Close code for a peer whose enrollment the gateway revoked. */
export const FEDERATION_CLOSE_REVOKED_CODE = 4002;
const REPLACEMENT_FLAP_WINDOW_MS = 5 * 60_000;
const REPLACEMENT_FLAP_THRESHOLD = 3;

/**
 * Liveness probe cadence (ssh ClientAliveInterval / ServerAliveInterval
 * analogue, both directions). A peer that misses one full interval's pong is
 * terminated, so a silently dropped link (sleep, NAT timeout, power loss) is
 * detected within one to two intervals instead of never — the close then
 * drives every existing onDisconnect/onClose consumer (peer status, remote
 * PTY reaping, reconnect backoff).
 */
export const FEDERATION_KEEPALIVE_INTERVAL_MS = 15_000;

/**
 * Hard ceiling on a single WebSocket message, both directions. Legitimate
 * messages are framed protocol payloads; transcript-bearing responses can
 * reach megabytes, so the ceiling is generous — but without one, ws defaults
 * to 100 MiB and a hostile enrolled peer can force that allocation per
 * message. WebSocket compression stays disabled, so this limits the
 * compressed application frame plus Noise tag;
 * FEDERATION_MAX_DECODED_FRAME_BYTES separately limits expanded plaintext.
 */
export const FEDERATION_MAX_FRAME_BYTES = 16 * 1024 * 1024;
// Match the decimal KB units shown by Federation Activity.
const FEDERATION_LARGE_FRAME_LOG_BYTES = 200_000;

export class FederationFrameTooLargeError extends Error {
  readonly code = "frame_too_large";

  constructor(
    readonly byteCount: number,
    readonly maxFrameBytes: number,
  ) {
    super(
      `Federation envelope exceeds configured frame send limit (${byteCount} > ${maxFrameBytes} bytes).`,
    );
    this.name = "FederationFrameTooLargeError";
  }
}

/**
 * Binary envelope frame: magic, uint32 header length, the JSON envelope
 * without `data`, then `data` raw. Carries every envelope kind with a byte
 * payload. A build that predates a kind decodes its frame to nothing.
 */
const FEDERATION_BLOB_FRAME_MAGIC = Buffer.from("PWRBLOB1", "ascii");
const FEDERATION_BLOB_FRAME_PREFIX_BYTES =
  FEDERATION_BLOB_FRAME_MAGIC.byteLength + 4;
const FEDERATION_BLOB_FRAME_MAX_HEADER_BYTES = 64 * 1024;
type FederationBinaryEnvelopeKind = Extract<FederationProtocolEnvelope, { data: Uint8Array }>["kind"];
const FEDERATION_BINARY_ENVELOPE_KINDS: ReadonlySet<unknown> = new Set<FederationBinaryEnvelopeKind>([
  "blob_chunk",
  "service_data",
]);

/** Envelope kinds that travel in a binary envelope frame, never as JSON. */
function isBinaryEnvelope<T extends { kind?: unknown }>(
  envelope: T,
): envelope is T & { kind: FederationBinaryEnvelopeKind } {
  return FEDERATION_BINARY_ENVELOPE_KINDS.has(envelope.kind);
}
export const FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const FEDERATION_SEND_BUFFER_POLL_MS = 5;
const FEDERATION_SEND_BUFFER_DRAIN_GUARD_MS = 250;

/**
 * The socket surface the keepalive watchdog needs. Structural (rather than
 * `WebSocket`) so unit tests can drive the congestion-forgiveness logic with
 * a fake — simulating a saturated slow link on a real loopback socket is not
 * deterministic.
 */
export type FederationKeepaliveSocket = {
  readyState: number;
  bufferedAmount: number;
  ping(): void;
  on(event: "pong", listener: () => void): unknown;
  once(event: "close", listener: () => void): unknown;
};

/**
 * WebSocket-level ping/pong watchdog. The counterpart answers pongs from the
 * protocol layer (ws auto-pong), so this needs no cooperation from the remote
 * application code — only a live link and an unwedged event loop.
 */
export class FederationSocketKeepalive {
  /**
   * Fired on every pong. The gateway assigns this once a session exists so
   * pongs count as session heartbeats — assignable after construction
   * because the watchdog is armed pre-auth, before there is a sessionId.
   */
  onLive?: () => void;
  private alive = true;
  private lastBufferedAmount = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    socket: FederationKeepaliveSocket,
    options: {
      intervalMs: number;
      onDead: () => void;
    },
  ) {
    socket.on("pong", () => {
      this.alive = true;
      this.onLive?.();
    });
    this.timer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!this.alive) {
        // A missed pong while the outbound queue SHRANK this interval is
        // congestion, not death: ws sends control frames in FIFO order, so
        // our own probe is parked behind data frames — a remote-PTY output
        // burst queues up to 1 MiB per session ahead of it, which on a slow
        // link takes longer than the probe interval to flush. Forgive only
        // while bytes are demonstrably moving; a genuinely dead link stops
        // draining once the kernel buffer fills, and the next tick counts.
        //
        // Strictly "shrank", not "non-empty": when a burst ends, the probe
        // is the LAST frame out, delivered the instant the queue hits zero
        // with its pong one RTT behind — so the drain-to-zero tick is
        // forgiven too, granting a full interval for that pong. An idle
        // dead link (0 → 0, no progress claim) still dies on schedule.
        // No re-ping while forgiven: the original probe is still queued or
        // just delivered, and a second one would sit behind the same data.
        const buffered = socket.bufferedAmount;
        const draining = buffered < this.lastBufferedAmount;
        this.lastBufferedAmount = buffered;
        if (draining) return;
        this.dispose();
        options.onDead();
        return;
      }
      this.alive = false;
      try {
        socket.ping();
      } catch {
        // The socket died between the readyState check and the ping; the
        // close event owns cleanup.
      }
      // Snapshot AFTER the ping so the probe's own bytes are inside the
      // baseline the drain check compares against.
      this.lastBufferedAmount = socket.bufferedAmount;
    }, options.intervalMs);
    this.timer.unref?.();
    socket.once("close", () => this.dispose());
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

type FederationSocketTransportHelloMessage = {
  kind: "transport.hello";
  transportVersion: number;
  protocolVersion: number;
  encryption: typeof FEDERATION_NOISE_TRANSPORT;
};

type FederationSocketAuthMessage = {
  /** Wire-format negotiation, not an additional permission. */
  peerDirectoryPaging?: boolean;
  peerDirectoryDelta?: boolean;
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  kind: "auth";
  mode: "enroll" | "reconnect";
  gatewayInstanceId: FederationInstanceId;
  peerInstanceId: FederationInstanceId;
  protocolVersion: number;
  nonce: string;
  capabilities: FederationCapability[];
  signatureBase64: string;
  inviteToken?: string;
  publicKeyPem?: string;
  label?: string;
  role?: FederationInstanceRole;
  endpoint?: string;
  profileName?: string;
  notes?: string;
  host?: FederationHostInfo;
  /** Absent on older peers; never infer permission from protocol support. */
  receiverPermissions?: FederationReceiverPermissions;
};

type FederationSocketChallengeMessage = {
  kind: "auth.challenge";
  gatewayInstanceId: FederationInstanceId;
  gatewayPublicKeyPem: string;
  protocolVersion: number;
  nonce: string;
  signatureBase64: string;
};

type FederationSocketAcceptedMessage = {
  peerDirectoryPaging?: boolean;
  peerDirectoryDelta?: boolean;
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  kind: "auth.accepted";
  gatewayInstanceId: FederationInstanceId;
  sessionId: FederationSessionId;
  protocolVersion: number;
  nonce: string;
  capabilities: FederationCapability[];
  signatureBase64: string;
};

type FederationSocketRejectedMessage = {
  kind: "auth.rejected";
  failure: FederationRedactedFailure;
};

type FederationSocketEnvelopeMessage = {
  kind: "envelope";
  envelope: FederationProtocolEnvelope;
};

type FederationSocketMessage =
  | FederationSocketTransportHelloMessage
  | FederationSocketAuthMessage
  | FederationSocketChallengeMessage
  | FederationSocketAcceptedMessage
  | FederationSocketRejectedMessage
  | FederationSocketEnvelopeMessage;

export type FederationGatewayConnection = {
  streamBarrier?: boolean;
  wireVersion?: 1 | 3;
  pwf3ThreadFiles?: Pwf3ThreadFilePolicy;
  remoteAddress?: string;
  localAddress?: string;
  via?: FederationConnectionVia;
  reportedClientAddress?: string;
  peerDirectoryPaging?: boolean;
  peerDirectoryDelta?: boolean;
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  peerId: FederationInstanceId;
  sessionId: FederationSessionId;
  capabilities: FederationCapability[];
  /** Local session metadata, never part of the signed acceptance message. */
  relaySupported?: boolean;
  sendEnvelope: (
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ) => void;
  cancelEnvelope?: (envelopeId: string) => boolean;
  sendEnvelopeWithBackpressure?: (
    envelope: FederationProtocolEnvelope,
  ) => Promise<void>;
  close: (code?: number, reason?: string) => void;
  /** Hard socket teardown for peers already presumed dead (stale sweep):
   *  a graceful close queues a frame a wedged socket may never deliver. */
  terminate?: () => void;
};

export type FederationGatewayWebSocketServerOptions = {
  pwf3?: () => ReturnType<typeof createRoutes>;
  instanceLabel?: (id: string) => string | undefined;
  gatewayInstanceId: FederationInstanceId;
  gatewayPrivateKeyPem: string;
  gatewayPublicKeyPem: string;
  host: string;
  port: number;
  store: FederationStore;
  /** Optional host implementation limit, applied after verifying the raw signed advertisement. */
  supportedCapabilities?: readonly FederationCapability[];
  sessions?: FederationSessionRegistry;
  /** Allow negotiated compression. Changing this requires a new session. */
  compressionEnabled?: boolean;
  /** Operational switch for Cloudflare ingress, independent of local federation. */
  cloudflareEnabled?: () => boolean;
  /**
   * Cryptographic verifier for `cf-access-jwt-assertion` headers on
   * Cloudflare-proxied pairing and PWF3 upgrades. When unset or returning
   * false (invalid) or undefined (verifier unavailable), pairing returns 404 so plain
   * Cloudflare Tunnels without verified Access JWTs never expose pairing.
   */
  verifyCloudflareAccessAssertion?: (params: {
    token: string;
    request: http.IncomingMessage;
  }) => Promise<boolean | undefined> | boolean | undefined;
  /**
   * Gateway's Noise static keypair. When set, every connection runs a Noise_IK
   * handshake (responder role) before auth, and all frames are encrypted. When
   * unset, the transport runs in plaintext "tunnel" mode (confidentiality is
   * expected from an outer TLS tunnel, e.g. Cloudflare).
   */
  noiseStatic?: NoiseKeyPair;
  /** Ping cadence; a peer missing one interval's pong is terminated. */
  keepaliveIntervalMs?: number;
  /** Per-WebSocket-message send and receive ceiling. */
  maxFrameBytes?: number;
  /** Logical send/receive ceiling, independent of compressed wire size. */
  maxDecodedFrameBytes?: number;
  /** Deadline for a connected socket to finish Noise + identity auth. */
  authTimeoutMs?: number;
  /** Optional in-memory short-code pairing coordinator served over HTTP. */
  pairingSessions?: FederationPairingSessions;
  /** Called once a peer finishes Noise IK enrollment with a one-time invite token. */
  onEnrollmentCompleted?: (info: {
    inviteToken: string;
    peerId: FederationInstanceId;
    label: string;
    permissionRole: FederationPeerRole;
    remoteAddress?: string;
    via?: FederationConnectionVia;
  }) => void;
  onConnection?: (connection: FederationGatewayConnection) => void;
  onDisconnect?: (connection: FederationGatewayConnection) => void;
  /**
   * A new connection for a peer id evicted an existing one.
   * `duplicateInstanceIdSuspected` flags repeated evictions inside the
   * detection window — the cloned-profile signature — so the runtime can
   * surface it to peers observing this instance in the peer directory.
   */
  onPeerReplaced?: (info: {
    peerId: FederationInstanceId;
    duplicateInstanceIdSuspected: boolean;
  }) => void;
  onEnvelope?: (
    envelope: FederationProtocolEnvelope,
    connection: FederationGatewayConnection,
  ) => void;
  /**
   * Wire-byte tap for envelope frames only (handshake/auth frames and
   * WebSocket keepalives are not reported). `byteCount` is the frame's
   * encoded application-message length including Noise tags, excluding
   * WebSocket headers, TCP/TLS overhead, handshake and ping/pong/close frames.
   */
  onEnvelopeTransfer?: (info: {
    peerId: FederationInstanceId;
    direction: "sent" | "received";
    byteCount: number;
    dataByteCount: number;
    envelope: FederationProtocolEnvelope;
  }) => void;
};

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]"]);

type PairingHttpAction = "hello" | "start" | "claim";

const PAIRING_BASE_PATHS = new Set([
  "/pwragent-pair",
  "/pwragent-federation/pair",
  "/pair",
]);

export function matchPairingHttpRoute(
  rawUrl: string | undefined,
): PairingHttpAction | undefined {
  if (!rawUrl) return undefined;
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "http://localhost").pathname;
  } catch {
    return undefined;
  }
  const normalized = pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
  if (PAIRING_BASE_PATHS.has(normalized)) return "hello";
  for (const base of PAIRING_BASE_PATHS) {
    if (normalized === `${base}/start`) return "start";
    if (normalized === `${base}/claim`) return "claim";
  }
  return undefined;
}

function hasCloudflareIngressHeaders(request: http.IncomingMessage): boolean {
  return (
    typeof request.headers["cf-ray"] === "string"
    || typeof request.headers["cf-access-jwt-assertion"] === "string"
    || typeof request.headers["cf-connecting-ip"] === "string"
  );
}

function writePairingHttpResponse(
  response: http.ServerResponse,
  result: PairingHttpResponse,
  options?: { closeSocketAfterWrite?: boolean },
): void {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    ...(options?.closeSocketAfterWrite ? { Connection: "close" } : {}),
    ...(result.headers ?? {}),
  };
  const finishSocket = options?.closeSocketAfterWrite
    ? () => {
        response.socket?.destroy();
      }
    : undefined;
  if (result.body !== undefined) {
    const encoded = JSON.stringify(result.body);
    headers["Content-Type"] = "application/json; charset=utf-8";
    headers["Content-Length"] = String(Buffer.byteLength(encoded, "utf8"));
    response.writeHead(result.status, headers);
    response.end(encoded, finishSocket);
    return;
  }
  response.writeHead(result.status, headers);
  response.end(finishSocket);
}

function readPairingJsonBody(
  request: http.IncomingMessage,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  return new Promise((resolve) => {
    const contentType = request.headers["content-type"];
    if (
      typeof contentType === "string"
      && !contentType.toLowerCase().includes("application/json")
    ) {
      resolve({ ok: false, status: 415 });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (outcome: { ok: true; body: unknown } | { ok: false; status: number }) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > PAIRING_MAX_BODY_BYTES) {
        // Stop buffering without destroying the underlying socket so the HTTP
        // 413 response can flush cleanly before closing the connection.
        request.pause();
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(buf);
    });
    request.on("end", () => {
      if (settled) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        finish({ ok: true, body: JSON.parse(text) });
      } catch {
        finish({ ok: false, status: 400 });
      }
    });
    request.on("error", () => finish({ ok: false, status: 400 }));
  });
}

/**
 * Refuse a specific-address listener that another process's wildcard
 * listener would share the port with.
 *
 * On macOS and the BSDs a socket bound to 127.0.0.1 coexists with another
 * process's `*:port`, and loopback connections then reach the more specific
 * socket. A second profile's gateway on 127.0.0.1:47830 silently took the
 * local traffic of a first profile listening on `*:47830`, including the
 * Cloudflare tunnel pointed at that port, and no bind ever failed. A
 * throwaway wildcard bind finds the other listener first. Only "in use"
 * counts: a host without IPv6 fails the `::` probe for an unrelated reason.
 */
export async function assertNoWildcardListener(host: string, port: number): Promise<void> {
  if (WILDCARD_HOSTS.has(host)) return;
  for (const wildcard of ["0.0.0.0", "::"]) {
    const inUse = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
      probe.listen({ host: wildcard, port, exclusive: true }, () => probe.close(() => resolve(false)));
    });
    if (inUse) {
      throw new Error(`Port ${port} is already in use by another process. Choose a different federation listener port.`);
    }
  }
}

function hasForbiddenDirectPhoneHeaders(headers: http.IncomingHttpHeaders): boolean {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("cf-")
      || lower.startsWith("tailscale-")
      || lower === "forwarded"
      || lower.startsWith("x-forwarded-")
      || lower === "via"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure ingress validation for Direct over tailnet phone upgrades.
 * Rejects loopback, LAN, public IPs, mismatched local addresses, self-dials,
 * reverse-proxy/edge headers, and non-matching Host headers.
 */
export function verifyDirectTailnetPhoneUpgrade(params: {
  remoteAddress: string | undefined;
  localAddress: string | undefined;
  headers: http.IncomingHttpHeaders;
  expectedHost: string;
  expectedPort: number;
  allowedLocalTailnetIps: readonly string[];
}): boolean {
  if (!isTailnetPeerIp(params.remoteAddress)) return false;
  if (hasForbiddenDirectPhoneHeaders(params.headers)) return false;
  if (!directHostHeaderMatches(params.headers.host, params.expectedHost, params.expectedPort)) return false;
  if (!params.localAddress) return false;
  const remote = stripIpv4MappedPrefix(params.remoteAddress!);
  const local = stripIpv4MappedPrefix(params.localAddress);
  if (remote === local) return false;
  const allowed = new Set(params.allowedLocalTailnetIps.map(stripIpv4MappedPrefix));
  if (allowed.size === 0 || !allowed.has(local)) return false;
  return true;
}

export type PhoneIngressPolicy =
  | { kind: "cloudflare" }
  | { kind: "tailscale-serve"; port: number; ready: () => Promise<boolean> }
  | { kind: "tailscale-direct"; port: number; ready: () => Promise<{ ok: boolean; localTailnetIps: readonly string[] }> };

export class FederationGatewayWebSocketServer {
  readonly securityProbes = new CloudflareOriginProbes();
  private readonly envelopeDiagnostics = new FederationEnvelopeDiagnostics();
  private readonly cloudflareCarriers = new Set<Duplex>();
  private cloudflareEpoch = 0;
  private pwf3?: ReturnType<typeof createRoutes>;
  private phone?: ReturnType<typeof createConnectRoute>;
  private phoneRouteKind?: "cloudflare" | "tailscale-serve" | "tailscale-direct";

  attachPhone(
    hostname: string,
    options: ConnectHostOptions,
    policy?: PhoneIngressPolicy | (() => Promise<boolean>),
  ) {
    const resolved: PhoneIngressPolicy =
      typeof policy === "function"
        ? { kind: "tailscale-serve", port: 443, ready: policy }
        : policy ?? { kind: "cloudflare" };
    const verify = this.options.verifyCloudflareAccessAssertion;
    if (
      !this.httpServer
      || this.stopping
      || this.phone
      || (resolved.kind === "cloudflare" && (!verify || this.options.cloudflareEnabled?.() === false))
    ) {
      throw new Error("Protected gateway unavailable");
    }
    const route = createConnectRoute(options, {
      hostname,
      matchHost: resolved.kind === "tailscale-serve"
        ? host => serveHostHeaderMatches(host, hostname, resolved.port)
        : resolved.kind === "tailscale-direct"
          ? host => directHostHeaderMatches(host, hostname, resolved.port)
          : undefined,
      verify: async request => {
        if (resolved.kind === "tailscale-direct") {
          // Run cheap local checks before any Tailscale CLI status probe.
          if (
            !isTailnetPeerIp(request.socket.remoteAddress)
            || hasForbiddenDirectPhoneHeaders(request.headers)
            || !directHostHeaderMatches(request.headers.host, hostname, resolved.port)
          ) {
            return false;
          }
          const state = await resolved.ready();
          if (!state.ok || this.phone !== route) return false;
          return verifyDirectTailnetPhoneUpgrade({
            remoteAddress: request.socket.remoteAddress,
            localAddress: request.socket.localAddress,
            headers: request.headers,
            expectedHost: hostname,
            expectedPort: resolved.port,
            allowedLocalTailnetIps: state.localTailnetIps,
          });
        }
        if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
        if (resolved.kind === "tailscale-serve") {
          // Serve adds identity only for tailnet users. Never accept Funnel,
          // a Cloudflare proxy or a bare device upgrade as a Serve connection.
          const login = request.headers["tailscale-user-login"];
          return typeof login === "string" && !!login.trim() && !hasCloudflareIngressHeaders(request)
            && request.headers["tailscale-funnel-request"] === undefined
            && await resolved.ready() && this.phone === route;
        }
        const token = request.headers["cf-access-jwt-assertion"];
        return typeof token === "string" && !!token && !!verify
          && await verify({ token, request }) === true && this.phone === route && !this.cloudflareDisabled(request)
          && this.options.cloudflareEnabled?.() !== false;
      },
    });
    this.phone = route;
    this.phoneRouteKind = resolved.kind;
    options.signal.addEventListener("abort", () => {
      if (this.phone === route) {
        this.phone = undefined;
        this.phoneRouteKind = undefined;
      }
    }, { once: true });
    return () => this.phone === route;
  }

  private httpServer?: http.Server;
  private wsServer?: WebSocketServer;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly sessions: FederationSessionRegistry;
  private stopping = false;
  private readonly connections = new Map<
    FederationInstanceId,
    FederationGatewayConnection
  >();
  private pairingSessions?: FederationPairingSessions;

  /** Recent eviction timestamps per peer id, for duplicate-id detection. */
  private readonly replacementsByPeerId = new Map<FederationInstanceId, number[]>();

  constructor(private readonly options: FederationGatewayWebSocketServerOptions) {
    this.sessions = options.sessions ?? new FederationSessionRegistry();
    this.pairingSessions = options.pairingSessions;
  }

  setPairingSessions(sessions: FederationPairingSessions | undefined): void {
    this.pairingSessions = sessions;
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.httpServer) {
      const address = this.httpServer.address();
      const port = typeof address === "object" && address ? address.port : this.options.port;
      return { url: `ws://${this.options.host}:${port}`, port };
    }
    this.stopping = false;
    this.pwf3 = this.options.pwf3?.();
    this.httpServer = http.createServer((request, response) => {
      if (this.cloudflareDisabled(request)) {
        response.writeHead(403, { "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (request.headers["x-pwragent-device"] !== undefined) {
        response.writeHead(404).end();
        return;
      }
      if (this.pwf3 && request.url?.startsWith("/v3/fed/pair/")) {
        void this.handleCarrierPairing(request, response);
        return;
      }
      const pairingAction = matchPairingHttpRoute(request.url);
      if (pairingAction) {
        void this.handlePairingHttpRequest(request, response, pairingAction);
        return;
      }
      const proof = this.securityProbes.observe(request);
      response.writeHead(proof ? 204 : 404, {
        "Cache-Control": "no-store",
        ...(proof ? { "X-PwrAgent-Probe-Proof": proof } : {}),
      });
      response.end();
    });
    this.wsServer = new WebSocketServer({
      noServer: true,
      maxPayload: this.options.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES,
      // In Noise mode ws sees incompressible ciphertext. Tunnel mode uses the
      // same negotiated inner codec so maxPayload continues to protect wire
      // bytes while the codec separately limits decompressed bytes.
      perMessageDeflate: false,
    });
    this.httpServer.on("upgrade", (request, socket, head) => {
      // These HTTP responses bypass ws. Release the socket after the write
      // flushes, even when the remote end remains open.
      const closeAfterFlush = () => socket.destroy();
      if (this.cloudflareDisabled(request)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", closeAfterFlush);
        return;
      }
      // Activation runs before the phone handler is attached. Record the
      // same route decision a live device would get, even for a probe.
      const device = request.headers["x-pwragent-device"];
      const deviceUpgrade = device === "1" && request.url === federationSocketPath && request.method === "GET";
      const proof = this.securityProbes.observe(request, deviceUpgrade);
      if (proof) {
        socket.end(`HTTP/1.1 204 No Content\r\nConnection: close\r\nCache-Control: no-store\r\nX-PwrAgent-Probe-Proof: ${proof}\r\n\r\n`, closeAfterFlush);
        return;
      }
      // Access also authenticates desktop peers. This header selects a trust
      // store only. Never retry a device handshake against desktop pins.
      if (device !== undefined) {
        if (deviceUpgrade && this.phone) {
          this.phone.upgrade(request, socket, head);
        } else socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n", closeAfterFlush);
        return;
      }
      if (request.url?.startsWith("/v3/fed/") || request.headers["sec-websocket-protocol"]?.split(",")
        .some(value => value.trim() === "pwragent-fed.v3")) {
        if (request.url !== federationSocketPath || request.method !== "GET" || !this.pwf3) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n", closeAfterFlush);
        } else if (hasCloudflareIngressHeaders(request)) {
          void this.upgradeCloudflareCarrier(request, socket, head);
        } else this.pwf3.upgrade(request, socket, head);
        return;
      }
      this.wsServer?.handleUpgrade(request, socket, head, (client) => {
        this.wsServer?.emit("connection", client, request);
      });
    });
    this.wsServer.on("connection", (socket, request) => void this.handleSocket(socket, request));
    // Belt-and-suspenders behind the per-socket keepalive: sweep sessions
    // whose heartbeat (envelopes or pongs) stopped without the socket's
    // close event ever firing, so the registry can never wedge "active".
    const keepaliveIntervalMs =
      this.options.keepaliveIntervalMs ?? FEDERATION_KEEPALIVE_INTERVAL_MS;
    this.sweepTimer = setInterval(() => {
      const expired = this.sessions.expireStaleSessions({
        now: Date.now(),
        heartbeatTimeoutMs: keepaliveIntervalMs * 4,
      });
      for (const session of expired) {
        log.warn("federation session expired without heartbeat", {
          peerId: session.peerId,
          sessionId: session.sessionId,
        });
        const connection = [...this.connections.values()].find(
          (candidate) => candidate.sessionId === session.sessionId,
        );
        // The heartbeat already stopped, so the socket is presumed wedged:
        // terminate rather than queue a close frame it may never deliver.
        (connection?.terminate ?? connection?.close)?.();
      }
    }, keepaliveIntervalMs);
    this.sweepTimer.unref?.();

    if (this.options.port !== 0) {
      await assertNoWildcardListener(this.options.host, this.options.port);
    }
    await new Promise<void>((resolve, reject) => {
      const server = this.httpServer;
      if (!server) {
        reject(new Error("Federation HTTP server was not initialized"));
        return;
      }
      server.once("error", reject);
      server.listen(this.options.port, this.options.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = this.httpServer.address();
    const port = typeof address === "object" && address ? address.port : this.options.port;
    return {
      url: `ws://${this.options.host}:${port}`,
      port,
    };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const wsServer = this.wsServer;
    const httpServer = this.httpServer;
    this.wsServer = undefined;
    this.httpServer = undefined;
    this.phone?.close();
    this.phone = undefined;
    this.closeCloudflareCarriers();
    this.pwf3?.stop();
    this.pwf3 = undefined;
    this.connections.clear();
    const httpClosed = httpServer && new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      // Also close incomplete HTTP requests. Upgraded sockets belong to ws.
      httpServer.closeAllConnections();
    });
    for (const client of wsServer?.clients ?? []) {
      client.close(1001, "Instance shutting down");
    }
    // A sleeping peer cannot acknowledge the close frame. Give responsive
    // peers a short handshake window, then release the remaining sockets.
    const deadline = wsServer?.clients.size ? setTimeout(() => {
      log.warn("terminating federation sockets still closing", { count: wsServer.clients.size });
      for (const client of wsServer.clients) client.terminate();
    }, 250) : undefined;
    try {
      await Promise.all([
        httpClosed,
        wsServer && new Promise<void>((resolve) => wsServer.close(() => resolve())),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }

  private cloudflareDisabled(request: http.IncomingMessage): boolean {
    // These headers identify the delivery route, never the peer's authority.
    // Cloudflare supplies them on traffic forwarded by an external connector too.
    return this.options.cloudflareEnabled?.() === false
      && (typeof request.headers["cf-ray"] === "string" || typeof request.headers["cf-connecting-ip"] === "string");
  }

  private async verifyIngress(request: http.IncomingMessage): Promise<boolean | undefined> {
    const verify = this.options.verifyCloudflareAccessAssertion;
    const assertion = request.headers["cf-access-jwt-assertion"];
    const token = typeof assertion === "string" ? assertion.trim() : "";
    if (!isLoopbackAddress(request.socket.remoteAddress) || this.options.cloudflareEnabled?.() === false) return false;
    if (!verify) return undefined;
    if (!token) return false;
    const epoch = this.cloudflareEpoch;
    try {
      const verified = await verify({ token, request });
      if (epoch !== this.cloudflareEpoch || this.options.cloudflareEnabled?.() === false) return false;
      return verified === undefined ? undefined : verified === true;
    } catch {
      return undefined;
    }
  }

  private async handleCarrierPairing(request: http.IncomingMessage, response: http.ServerResponse) {
    const routes = this.pwf3;
    if (hasCloudflareIngressHeaders(request) && !await this.verifyIngress(request)) {
      if (!response.destroyed) writePairingHttpResponse(response, { status: 404 });
      return;
    }
    if (!response.destroyed && routes === this.pwf3) await routes?.handle(request, response);
  }

  private async upgradeCloudflareCarrier(request: http.IncomingMessage, socket: Duplex, head: Buffer) {
    // Include pending upgrades so disabling the tunnel also cancels a slow verifier.
    this.cloudflareCarriers.add(socket);
    socket.once("close", () => this.cloudflareCarriers.delete(socket));
    socket.once("error", () => socket.destroy());
    const verified = await this.verifyIngress(request);
    if (socket.destroyed) return;
    if (verified !== true || !this.pwf3) {
      const refusal = verified === undefined
        ? "503 Service Unavailable\r\nX-PwrAgent-Error: cloudflare-verifier-unavailable"
        : "403 Forbidden";
      socket.end(`HTTP/1.1 ${refusal}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`, () => socket.destroy());
      return;
    }
    this.pwf3.upgrade(request, socket, head);
  }

  private closeCloudflareCarriers() {
    this.cloudflareEpoch++;
    for (const socket of this.cloudflareCarriers) socket.destroy();
    this.cloudflareCarriers.clear();
  }

  private async handlePairingHttpRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    action: PairingHttpAction,
  ): Promise<void> {
    const cloudflareIngress = hasCloudflareIngressHeaders(request);
    if (cloudflareIngress) {
      const verified = await this.verifyIngress(request);
      if (response.writableEnded || response.destroyed) return;
      if (!verified) {
        writePairingHttpResponse(response, { status: 404 });
        return;
      }
    }
    const method = (request.method ?? "GET").toUpperCase();
    const coordinator = this.pairingSessions;
    if (action === "hello") {
      if (method !== "GET") {
        writePairingHttpResponse(response, {
          status: 405,
          headers: { Allow: "GET" },
        });
        return;
      }
      if (!coordinator) {
        writePairingHttpResponse(response, {
          status: 404,
          headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        });
        return;
      }
      writePairingHttpResponse(response, coordinator.handleHello());
      return;
    }
    if (method !== "POST") {
      writePairingHttpResponse(response, {
        status: 405,
        headers: { Allow: "POST" },
      });
      return;
    }
    if (!coordinator) {
      writePairingHttpResponse(response, {
        status: 410,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        body: { error: "closed" },
      });
      return;
    }
    const parsed = await readPairingJsonBody(request);
    if (response.writableEnded || response.destroyed) return;
    if (!parsed.ok) {
      writePairingHttpResponse(
        response,
        {
          status: parsed.status,
          body: { error: parsed.status === 413 ? "body-too-large" : "invalid-request" },
        },
        { closeSocketAfterWrite: parsed.status === 413 },
      );
      return;
    }
    const reportedClient = cloudflareIngress
      ? request.headers["cf-connecting-ip"]
      : undefined;
    const remoteAddress =
      typeof reportedClient === "string" && net.isIP(reportedClient.trim())
        ? reportedClient.trim()
        : request.socket.remoteAddress;
    const result = action === "start"
      ? coordinator.handleStart({ body: parsed.body, remoteAddress })
      : await coordinator.handleClaim({ body: parsed.body, remoteAddress });
    if (response.writableEnded || response.destroyed) return;
    writePairingHttpResponse(response, result);
  }

  closeCloudflareConnections(): void {
    this.closeCloudflareCarriers();
    if (this.phoneRouteKind === "cloudflare") {
      this.phone?.close();
      this.phone = undefined;
      this.phoneRouteKind = undefined;
    }
    for (const connection of this.connections.values()) {
      if (connection.via === "cloudflare-tunnel") (connection.terminate ?? connection.close)();
    }
  }

  closePeer(peerId: FederationInstanceId): boolean {
    const connection = this.connections.get(peerId);
    if (!connection) return false;
    this.connections.delete(peerId);
    this.sessions.closePeerSessions({
      peerId,
      closedAt: Date.now(),
      reason: "revoked",
    });
    // Application close code so the revoked client can report "re-pair
    // needed" instead of a generic connection loss.
    connection.close(FEDERATION_CLOSE_REVOKED_CODE, "revoked");
    return true;
  }

  activeConnectionCount(): number {
    return this.connections.size;
  }

  activeConnections(): FederationActiveConnection[] {
    return [...this.connections.values()].map((connection) => ({
      peerId: connection.peerId,
      direction: "incoming",
      remoteAddress: connection.remoteAddress,
      localAddress: connection.localAddress,
      via: connection.via,
      reportedClientAddress: connection.reportedClientAddress,
    }));
  }

  private async handleSocket(socket: WebSocket, request: http.IncomingMessage): Promise<void> {
    const reader = new FederationFrameReader(socket);

    // Armed for the socket's whole life, pre-auth included: a link that dies
    // silently is terminated after one missed pong instead of parking a
    // half-open connection forever.
    const keepalive = new FederationSocketKeepalive(socket, {
      intervalMs:
        this.options.keepaliveIntervalMs ?? FEDERATION_KEEPALIVE_INTERVAL_MS,
      onDead: () => {
        log.warn("federation peer failed keepalive; terminating socket");
        socket.terminate();
      },
    });
    // A live socket that upgrades and then never finishes auth would pass
    // keepalive forever (ws auto-pong needs no cooperation), so the auth
    // exchange gets its own deadline — the gateway-side mirror of the
    // client's FederationConnectDeadline.
    const authDeadline = setTimeout(() => {
      log.warn("federation auth deadline exceeded; terminating socket");
      socket.terminate();
    }, this.options.authTimeoutMs ?? FEDERATION_CONNECT_TIMEOUT_MS);
    authDeadline.unref?.();
    socket.once("close", () => clearTimeout(authDeadline));

    // Phase 1: Noise_IK handshake (responder). Skipped in tunnel mode.
    let transport: NoiseTransport | undefined;
    let channelBinding = "";
    if (this.options.noiseStatic) {
      sendFrame(socket, {
        kind: "transport.hello",
        transportVersion: FEDERATION_TRANSPORT_VERSION,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        encryption: FEDERATION_NOISE_TRANSPORT,
      });
      try {
        const handshake = new NoiseIKHandshake({
          role: "responder",
          localStatic: this.options.noiseStatic,
        });
        handshake.readMessage1(await reader.next());
        socket.send(handshake.writeMessage2());
        transport = handshake.split();
        channelBinding = transport.handshakeHash.toString("base64");
      } catch {
        log.warn("federation Noise handshake rejected");
        socket.close();
        return;
      }
    }

    // Phase 2: signed identity auth, carried inside the encrypted channel.
    const challengeNonce = `challenge:${randomUUID()}`;
    const challengeMessage = buildFederationGatewayChallengeMessage({
      gatewayInstanceId: this.options.gatewayInstanceId,
      gatewayPublicKeyPem: this.options.gatewayPublicKeyPem,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      nonce: challengeNonce,
    });
    sendFrame(
      socket,
      {
        kind: "auth.challenge",
        gatewayInstanceId: this.options.gatewayInstanceId,
        gatewayPublicKeyPem: this.options.gatewayPublicKeyPem,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        nonce: challengeNonce,
        signatureBase64: signFederationMessage({
          privateKeyPem: this.options.gatewayPrivateKeyPem,
          message: challengeMessage,
        }),
      },
      transport,
    );

    let authFrame: Buffer;
    try {
      authFrame = await reader.next();
    } catch {
      return;
    }
    let message: FederationSocketMessage | undefined;
    try {
      message = decodeFrame(authFrame, transport, {
        maxDecodedBytes:
          this.options.maxDecodedFrameBytes
          ?? FEDERATION_MAX_DECODED_FRAME_BYTES,
      });
    } catch (error) {
      closeAfterFrameDecodeFailure(socket, error);
      return;
    }
    if (!message || message.kind !== "auth") {
      this.options.store.appendAudit({
        kind: "rejected",
        createdAt: Date.now(),
        detail: "policy_denied",
      });
      sendFrame(
        socket,
        {
          kind: "auth.rejected",
          failure: federationFailure("policy_denied"),
        },
        transport,
      );
      socket.close();
      return;
    }
    this.options.store.appendAudit({
      peerId: isFederationInstanceId(message.peerInstanceId)
        ? message.peerInstanceId
        : undefined,
      kind: "connect_attempt",
      createdAt: Date.now(),
      detail: message.mode,
    });
    if (message.nonce !== challengeNonce) {
      this.options.store.appendAudit({
        peerId: isFederationInstanceId(message.peerInstanceId)
          ? message.peerInstanceId
          : undefined,
        kind: "rejected",
        createdAt: Date.now(),
        detail: "policy_denied",
      });
      sendFrame(
        socket,
        {
          kind: "auth.rejected",
          failure: federationFailure("policy_denied"),
        },
        transport,
      );
      socket.close();
      return;
    }
    // Keep the signed advertisement intact. Limit the grant for this
    // connection only, so direct routes remain independently upgradeable.
    let supported = this.options.supportedCapabilities ?? FEDERATION_CAPABILITIES;
    if (hasCloudflareIngressHeaders(request) && supported.includes("pwf3_ready_v1")
      && Array.isArray(message.capabilities) && message.capabilities.includes("pwf3_ready_v1")) {
      const verified = await this.verifyIngress(request);
      if (socket.readyState !== WebSocket.OPEN || this.stopping) return;
      if (verified !== true) supported = supported.filter(name => name !== "pwf3_ready_v1");
    }
    const decision = this.authenticate(message, channelBinding, supported);
    if (!decision.accepted) {
      this.options.store.appendAudit({
        peerId: isFederationInstanceId(message.peerInstanceId)
          ? message.peerInstanceId
          : undefined,
        kind: "rejected",
        createdAt: Date.now(),
        detail: decision.failure.code,
      });
      sendFrame(
        socket,
        { kind: "auth.rejected", failure: decision.failure },
        transport,
      );
      socket.close();
      return;
    }

    // Verify the signed request unchanged, then narrow the granted session
    // capabilities before signing the acceptance. Either endpoint can opt out.
    if (this.options.compressionEnabled === false) {
      decision.capabilities = decision.capabilities.filter(
        (capability) => capability !== FEDERATION_BROTLI_CAPABILITY,
      );
    }
    // The switch may have changed while Noise/authentication was in flight.
    if (this.cloudflareDisabled(request)) { socket.close(); return; }
    const sessionId = `federation-session:${randomUUID()}`;
    this.sessions.openSession({
      sessionId,
      peerId: decision.peer.id,
      connectedAt: Date.now(),
      capabilities: decision.capabilities,
    });
    const diagnosticsContext: EnvelopeDiagnosticsContext = {
      diagnostics: this.envelopeDiagnostics,
      peerId: decision.peer.id,
      instanceLabel: this.options.instanceLabel,
    };
    const outboundQueue = new FederationOutboundQueue(
      socket,
      (envelope) => {
        const byteCount = sendFrame(
          socket,
          { kind: "envelope", envelope },
          transport,
          {
            maxFrameBytes: this.options.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES,
            maxDecodedFrameBytes: this.options.maxDecodedFrameBytes,
            compressionEnabled: decision.capabilities.includes(
              FEDERATION_BROTLI_CAPABILITY,
            ),
          },
          diagnosticsContext,
        );
        if (byteCount > 0) {
          this.options.onEnvelopeTransfer?.({
            peerId: decision.peer.id,
            direction: "sent",
            byteCount,
            dataByteCount: envelopeDataBytes.get(envelope)!,
            envelope,
          });
        }
      },
      () => waitForFederationSendCapacity(socket, 0),
    );
    socket.once("close", () => {
      outboundQueue.dispose(new Error("Federation connection closed while sending."));
    });
    const connection: FederationGatewayConnection = {
      ...describeIngress(request),
      peerDirectoryPaging: message.peerDirectoryPaging === true,
      peerDirectoryDelta: message.peerDirectoryPaging === true && message.peerDirectoryDelta === true,
      navigationQueryProtocol:
        message.navigationQueryProtocol === 2 ? 2 : undefined,
      resourceCheckoutProtocol: message.resourceCheckoutProtocol === 2 ? 2 : undefined,
      peerId: decision.peer.id,
      sessionId,
      capabilities: decision.capabilities,
      relaySupported: message.capabilities.includes("gateway_relay")
        && (!this.options.supportedCapabilities || this.options.supportedCapabilities.includes("gateway_relay")),
      sendEnvelope: (envelope, callbacks) => { outboundQueue.send(envelope, callbacks); },
      cancelEnvelope: (envelopeId) => outboundQueue.cancel(envelopeId),
      sendEnvelopeWithBackpressure: async (envelope) => {
        const byteCount = await sendFrameWithBackpressure(
          socket,
          { kind: "envelope", envelope },
          transport,
          {
            maxFrameBytes: this.options.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES,
            maxDecodedFrameBytes: this.options.maxDecodedFrameBytes,
            compressionEnabled: decision.capabilities.includes(
              FEDERATION_BROTLI_CAPABILITY,
            ),
          },
          diagnosticsContext,
        );
        if (byteCount > 0) {
          this.options.onEnvelopeTransfer?.({
            peerId: decision.peer.id,
            direction: "sent",
            byteCount,
            dataByteCount: envelopeDataBytes.get(envelope)!,
            envelope,
          });
        }
      },
      close: (code?: number, reason?: string) => socket.close(code, reason),
      terminate: () => socket.terminate(),
    };
    const previous = this.connections.get(connection.peerId);
    if (previous && previous.sessionId !== connection.sessionId) {
      // Evictions were previously silent (bare close, no log, no audit),
      // which made a duplicate-identity kick loop invisible. Audit the
      // eviction BEFORE the new session's "connected" row so the trail
      // reads in causal order, and close with an application code the
      // client can distinguish from a network drop. Repeated evictions
      // inside the window are the cloned-profile signature — flag them.
      const now = Date.now();
      const replacements = [
        ...(this.replacementsByPeerId.get(connection.peerId) ?? []).filter(
          (at) => now - at < REPLACEMENT_FLAP_WINDOW_MS,
        ),
        now,
      ];
      this.replacementsByPeerId.set(connection.peerId, replacements);
      const duplicateSuspected =
        replacements.length >= REPLACEMENT_FLAP_THRESHOLD;
      this.options.store.appendAudit({
        peerId: connection.peerId,
        sessionId: previous.sessionId,
        kind: "disconnected",
        createdAt: now,
        detail: duplicateSuspected
          ? "replaced:duplicate_instance_id_suspected"
          : "replaced",
      });
      log.warn("federation peer session replaced", {
        peerId: connection.peerId,
        previousSessionId: previous.sessionId,
        sessionId,
        replacementsInWindow: replacements.length,
        duplicateInstanceIdSuspected: duplicateSuspected,
      });
      previous.close(
        FEDERATION_CLOSE_REPLACED_CODE,
        duplicateSuspected
          ? "replaced_by_new_session duplicate_instance_id_suspected"
          : "replaced_by_new_session",
      );
      this.options.onPeerReplaced?.({
        peerId: connection.peerId,
        duplicateInstanceIdSuspected: duplicateSuspected,
      });
    }
    this.connections.set(connection.peerId, connection);
    this.options.store.appendAudit({
      peerId: connection.peerId,
      sessionId,
      kind: "connected",
      createdAt: Date.now(),
      detail: message.mode,
    });
    sendFrame(
      socket,
      {
        kind: "auth.accepted",
        peerDirectoryPaging: message.peerDirectoryPaging === true,
        peerDirectoryDelta: message.peerDirectoryPaging === true && message.peerDirectoryDelta === true,
        navigationQueryProtocol:
          message.navigationQueryProtocol === 2 ? 2 : undefined,
        resourceCheckoutProtocol: message.resourceCheckoutProtocol === 2 ? 2 : undefined,
        gatewayInstanceId: this.options.gatewayInstanceId,
        sessionId,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        nonce: challengeNonce,
        capabilities: decision.capabilities,
        signatureBase64: signFederationMessage({
          privateKeyPem: this.options.gatewayPrivateKeyPem,
          message: buildFederationGatewayAcceptedMessage({
            gatewayInstanceId: this.options.gatewayInstanceId,
            peerInstanceId: decision.peer.id,
            sessionId,
            protocolVersion: FEDERATION_PROTOCOL_VERSION,
            nonce: challengeNonce,
            capabilities: decision.capabilities,
          }),
        }),
      },
      transport,
    );
    clearTimeout(authDeadline);
    // Pongs count as session liveness alongside envelopes, so an idle but
    // healthy peer never trips the stale-session sweep.
    keepalive.onLive = () => {
      this.sessions.heartbeat(sessionId, Date.now());
    };
    this.options.onConnection?.(connection);
    if (message.mode === "enroll" && message.inviteToken) {
      const enrolledInfo = {
        inviteToken: message.inviteToken,
        peerId: decision.peer.id,
        label: decision.peer.label,
        permissionRole: decision.peer.permissionRole ?? ("full" as const),
        remoteAddress: connection.remoteAddress,
        via: connection.via,
      };
      this.pairingSessions?.notifyEnrollmentCompleted(enrolledInfo);
      this.options.onEnrollmentCompleted?.(enrolledInfo);
    }
    socket.once("close", () => {
      this.sessions.closeSession({
        sessionId,
        closedAt: Date.now(),
        reason: "transport_closed",
      });
      // A replaced session no longer owns the peer entry; its eviction
      // was already audited on the replace path — don't add a second,
      // later "disconnected" row for the same session.
      const stillOwner =
        this.connections.get(connection.peerId)?.sessionId === sessionId;
      if (stillOwner) {
        this.connections.delete(connection.peerId);
      }
      if (!this.stopping && stillOwner) {
        this.options.store.appendAudit({
          peerId: connection.peerId,
          sessionId,
          kind: "disconnected",
          createdAt: Date.now(),
          detail: "transport_closed",
        });
      }
      this.options.onDisconnect?.(connection);
    });

    // Phase 3: stream envelopes.
    for (;;) {
      let frame: Buffer;
      try {
        frame = await reader.next();
      } catch {
        return;
      }
      let next: FederationSocketMessage | undefined;
      try {
        next = decodeFrame(frame, transport, {
          compressionEnabled: decision.capabilities.includes(
            FEDERATION_BROTLI_CAPABILITY,
          ),
          maxDecodedBytes:
            this.options.maxDecodedFrameBytes
            ?? FEDERATION_MAX_DECODED_FRAME_BYTES,
        });
      } catch (error) {
        closeAfterFrameDecodeFailure(socket, error);
        return;
      }
      if (!next || next.kind !== "envelope") continue;
      observeReceivedEnvelope(next.envelope, frame.byteLength, diagnosticsContext);
      this.sessions.heartbeat(sessionId, Date.now());
      this.options.onEnvelopeTransfer?.({
        peerId: connection.peerId,
        direction: "received",
        byteCount: frame.byteLength,
        dataByteCount: envelopeDataBytes.get(next.envelope)!,
        envelope: next.envelope,
      });
      this.options.onEnvelope?.(next.envelope, connection);
    }
  }

  private authenticate(
    message: FederationSocketAuthMessage,
    channelBinding: string,
    supportedCapabilities: readonly FederationCapability[],
  ) {
    if (message.gatewayInstanceId !== this.options.gatewayInstanceId) {
      return {
        accepted: false as const,
        failure: federationFailure("wrong_gateway"),
      };
    }
    if (message.mode === "enroll") {
      if (!message.inviteToken || !message.publicKeyPem || !message.role) {
        return {
          accepted: false as const,
          failure: federationFailure("missing_invite"),
        };
      }
      return completeFederationEnrollment({
        store: this.options.store,
        supportedCapabilities,
        gatewayInstanceId: this.options.gatewayInstanceId,
        inviteToken: message.inviteToken,
        now: Date.now(),
        channelBinding,
        peer: {
          instanceId: message.peerInstanceId,
          label: message.label ?? message.peerInstanceId,
          role: message.role,
          publicKeyPem: message.publicKeyPem,
          capabilities: message.capabilities,
          protocolVersion: message.protocolVersion,
          nonce: message.nonce,
          signatureBase64: message.signatureBase64,
          endpoint: message.endpoint,
          profileName: message.profileName,
          notes: message.notes,
          host: message.host,
          receiverPermissions: message.receiverPermissions,
        },
      });
    }
    return authenticateFederationReconnect({
      store: this.options.store,
      supportedCapabilities,
      gatewayInstanceId: this.options.gatewayInstanceId,
      peerInstanceId: message.peerInstanceId,
      protocolVersion: message.protocolVersion,
      nonce: message.nonce,
      requestedCapabilities: message.capabilities,
      signatureBase64: message.signatureBase64,
      channelBinding,
      now: Date.now(),
      label: message.label,
      profileName: message.profileName,
      notes: message.notes,
      host: message.host,
      receiverPermissions: message.receiverPermissions,
    });
  }
}

export type FederationClientWebSocketClient = {
  streamBarrier?: boolean;
  wireVersion?: 1 | 3;
  pwf3ThreadFiles?: Pwf3ThreadFilePolicy;
  /** Start delivery after the caller installs its authenticated connection. Idempotent. */
  startReceiving: () => void;
  peerDirectoryPaging?: boolean;
  peerDirectoryDelta?: boolean;
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  sessionId: FederationSessionId;
  capabilities: FederationCapability[];
  sendEnvelope: (
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ) => void;
  cancelEnvelope?: (envelopeId: string) => boolean;
  sendEnvelopeWithBackpressure?: (
    envelope: FederationProtocolEnvelope,
  ) => Promise<void>;
  close: () => void;
};

export async function connectFederationClient(params: {
  /** Keep post-auth frames queued until startReceiving is called. */
  deferReceiving?: boolean;
  instanceLabel?: (id: string) => string | undefined;
  url: string;
  mode: "enroll" | "reconnect";
  gatewayInstanceId: FederationInstanceId;
  gatewayPublicKeyPem: string;
  peerInstanceId: FederationInstanceId;
  privateKeyPem: string;
  publicKeyPem: string;
  capabilities: readonly FederationCapability[];
  inviteToken?: string;
  label?: string;
  role?: FederationInstanceRole;
  endpoint?: string;
  profileName?: string;
  notes?: string;
  host?: FederationHostInfo;
  /** Absent on older peers; never infer permission from protocol support. */
  receiverPermissions?: FederationReceiverPermissions;
  headers?: Record<string, string>;
  clientCertificate?: string;
  clientPrivateKey?: string;
  /**
   * Custom outer-transport socket factory (e.g. an SSH stdio forward). When
   * set, the WebSocket upgrade runs over the returned stream instead of a
   * direct TCP/TLS connection; `url` still names the inner listener so the
   * upgrade Host header matches. Everything inside — Noise handshake,
   * channel-bound auth, envelopes — is unchanged.
   */
  createSocket?: () => Duplex;
  /**
   * Deadline for the whole pre-session exchange: TCP/TLS connect, WebSocket
   * upgrade, transport hello, Noise handshake, and identity auth. Without it a
   * peer that accepts the upgrade and then goes silent parks this promise
   * forever, which stalls the caller's endpoint walk and reconnect loop.
   */
  connectTimeoutMs?: number;
  /** Ping cadence; a gateway missing one interval's pong is terminated. */
  keepaliveIntervalMs?: number;
  /** Per-WebSocket-message send and receive ceiling. */
  maxFrameBytes?: number;
  /** Logical send/receive ceiling, independent of compressed wire size. */
  maxDecodedFrameBytes?: number;
  /** Client's Noise static keypair. Enables encryption (initiator role). */
  noiseStatic?: NoiseKeyPair;
  /** Pinned gateway Noise static public key (raw 32 bytes), from the invite. */
  gatewayNoisePublicKey?: Buffer;
  onEnvelope?: (envelope: FederationProtocolEnvelope) => void;
  /**
   * Wire-byte tap for envelope frames only, mirroring the gateway's
   * `onEnvelopeTransfer`. The peer is implicitly the gateway this
   * client dialed; the caller attributes accordingly.
   */
  onEnvelopeTransfer?: (info: {
    direction: "sent" | "received";
    byteCount: number;
    dataByteCount: number;
    envelope: FederationProtocolEnvelope;
  }) => void;
  /**
   * Called once when the transport ends. `info` carries the WebSocket
   * close code/reason when the peer closed cleanly (e.g. 4001
   * "replaced_by_new_session"); undefined for socket errors.
   */
  onClose?: (info?: { code: number; reason: string }) => void;
}): Promise<FederationClientWebSocketClient> {
  const connectTimeoutMs =
    params.connectTimeoutMs ?? FEDERATION_CONNECT_TIMEOUT_MS;
  const maxPayload = params.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES;
  const socket = new WebSocket(
    params.url,
    params.createSocket
      ? {
          headers: params.headers,
          handshakeTimeout: connectTimeoutMs,
          maxPayload,
          perMessageDeflate: false,
          agent: outerSocketAgent(params.createSocket),
        }
      : {
          headers: params.headers,
          handshakeTimeout: connectTimeoutMs,
          maxPayload,
          perMessageDeflate: false,
          cert: params.clientCertificate,
          key: params.clientPrivateKey,
        },
  );
  // Attach the reader before "open" so no inbound frame can be missed.
  const reader = new FederationFrameReader(socket);
  // `handshakeTimeout` only covers the upgrade. This deadline also covers the
  // frames after it, so a peer that upgrades and then stays silent still fails.
  const connectDeadline = new FederationConnectDeadline(socket, connectTimeoutMs);
  try {
    return await establishFederationClient(params, socket, reader);
  } finally {
    connectDeadline.clear();
  }
}

const FEDERATION_CONNECT_TIMEOUT_MS = 20_000;

// Closes the socket if the pre-session exchange has not finished in time. The
// close makes every pending `reader.next()` reject, so the caller's await
// chain unwinds instead of parking forever.
class FederationConnectDeadline {
  private timer?: ReturnType<typeof setTimeout>;

  constructor(socket: WebSocket, timeoutMs: number) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      log.warn("federation connect deadline exceeded", { timeoutMs });
      socket.close(1002, "Federation connect timeout");
      socket.terminate();
    }, timeoutMs);
    this.timer.unref?.();
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

async function establishFederationClient(
  params: Parameters<typeof connectFederationClient>[0],
  socket: WebSocket,
  reader: FederationFrameReader,
): Promise<FederationClientWebSocketClient> {
  const maxFrameBytes = params.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES;
  const diagnosticsContext: EnvelopeDiagnosticsContext = {
    diagnostics: new FederationEnvelopeDiagnostics(),
    peerId: params.gatewayInstanceId,
    instanceLabel: params.instanceLabel,
  };
  await waitForOpen(socket);

  // Phase 1: Noise_IK handshake (initiator). Skipped in tunnel mode.
  let transport: NoiseTransport | undefined;
  let channelBinding = "";
  if (params.noiseStatic) {
    if (!params.gatewayNoisePublicKey) {
      socket.close();
      throw new Error("Missing pinned gateway Noise key for encrypted federation");
    }
    const hello = decodeFrame(await reader.next());
    if (
      !hello
      || hello.kind !== "transport.hello"
      || hello.transportVersion !== FEDERATION_TRANSPORT_VERSION
      || hello.protocolVersion !== FEDERATION_PROTOCOL_VERSION
      || hello.encryption !== FEDERATION_NOISE_TRANSPORT
    ) {
      socket.close(1002, "Unsupported federation transport");
      throw new Error(
        `Federation gateway does not support required Noise transport version ${FEDERATION_TRANSPORT_VERSION}.`,
      );
    }
    try {
      const handshake = new NoiseIKHandshake({
        role: "initiator",
        localStatic: params.noiseStatic,
        remoteStaticPublicKey: params.gatewayNoisePublicKey,
      });
      socket.send(handshake.writeMessage1());
      handshake.readMessage2(await reader.next());
      transport = handshake.split();
      channelBinding = transport.handshakeHash.toString("base64");
    } catch (error) {
      socket.close();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  // Phase 2: identity auth.
  let challenge: FederationSocketMessage | undefined;
  try {
    challenge = decodeFrame(await reader.next(), transport, {
      maxDecodedBytes:
        params.maxDecodedFrameBytes ?? FEDERATION_MAX_DECODED_FRAME_BYTES,
    });
  } catch (error) {
    closeAfterFrameDecodeFailure(socket, error);
    throw error;
  }
  if (challenge?.kind === "auth.rejected") {
    socket.close();
    throw new Error(challenge.failure.code);
  }
  if (
    !challenge ||
    challenge.kind !== "auth.challenge" ||
    challenge.gatewayInstanceId !== params.gatewayInstanceId ||
    challenge.gatewayPublicKeyPem !== params.gatewayPublicKeyPem ||
    challenge.protocolVersion !== FEDERATION_PROTOCOL_VERSION
  ) {
    socket.close();
    throw new Error("Invalid federation auth challenge");
  }
  const challengeSignatureValid = verifyFederationMessageSignature({
    publicKeyPem: params.gatewayPublicKeyPem,
    message: buildFederationGatewayChallengeMessage({
      gatewayInstanceId: challenge.gatewayInstanceId,
      gatewayPublicKeyPem: challenge.gatewayPublicKeyPem,
      protocolVersion: challenge.protocolVersion,
      nonce: challenge.nonce,
    }),
    signatureBase64: challenge.signatureBase64,
  });
  if (!challengeSignatureValid) {
    socket.close();
    throw new Error("Invalid federation auth challenge signature");
  }
  const messageToSign = buildFederationProofMessage({
    purpose: params.mode === "enroll" ? "enroll" : "reconnect",
    gatewayInstanceId: params.gatewayInstanceId,
    peerInstanceId: params.peerInstanceId,
    publicKeyPem: params.publicKeyPem,
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    nonce: challenge.nonce,
    capabilities: params.capabilities,
    channelBinding,
  });
  const authMessage: FederationSocketAuthMessage = {
    peerDirectoryPaging: true,
    peerDirectoryDelta: true,
    navigationQueryProtocol: 2,
    resourceCheckoutProtocol: 2,
    kind: "auth",
    mode: params.mode,
    gatewayInstanceId: params.gatewayInstanceId,
    peerInstanceId: params.peerInstanceId,
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    nonce: challenge.nonce,
    capabilities: params.capabilities.slice(),
    signatureBase64: signFederationMessage({
      privateKeyPem: params.privateKeyPem,
      message: messageToSign,
    }),
    inviteToken: params.inviteToken,
    publicKeyPem: params.mode === "enroll" ? params.publicKeyPem : undefined,
    label: params.label,
    role: params.role,
    endpoint: params.endpoint,
    profileName: params.profileName,
    notes: params.notes,
    host: params.host,
    receiverPermissions: params.receiverPermissions,
  };
  sendFrame(socket, authMessage, transport);

  let accepted: FederationSocketMessage | undefined;
  try {
    accepted = decodeFrame(await reader.next(), transport, {
      maxDecodedBytes:
        params.maxDecodedFrameBytes ?? FEDERATION_MAX_DECODED_FRAME_BYTES,
    });
  } catch (error) {
    closeAfterFrameDecodeFailure(socket, error);
    throw error;
  }
  if (accepted?.kind === "auth.rejected") {
    socket.close();
    throw new Error(accepted.failure.code);
  }
  if (!accepted || accepted.kind !== "auth.accepted") {
    socket.close();
    throw new Error("Unexpected federation auth response");
  }
  const acceptedSignatureValid =
    accepted.gatewayInstanceId === params.gatewayInstanceId &&
    accepted.nonce === challenge.nonce &&
    accepted.protocolVersion === FEDERATION_PROTOCOL_VERSION &&
    verifyFederationMessageSignature({
      publicKeyPem: params.gatewayPublicKeyPem,
      message: buildFederationGatewayAcceptedMessage({
        gatewayInstanceId: accepted.gatewayInstanceId,
        peerInstanceId: params.peerInstanceId,
        sessionId: accepted.sessionId,
        protocolVersion: accepted.protocolVersion,
        nonce: accepted.nonce,
        capabilities: accepted.capabilities,
      }),
      signatureBase64: accepted.signatureBase64,
    });
  if (!acceptedSignatureValid) {
    socket.close();
    throw new Error("Invalid federation auth acceptance signature");
  }
  const acceptedCapabilities = knownCapabilities(accepted.capabilities);
  const compressionEnabled = acceptedCapabilities.includes(
    FEDERATION_BROTLI_CAPABILITY,
  );
  // Carry the close code/reason to the runtime — dropping them made a
  // deliberate "replaced_by_new_session" eviction indistinguishable
  // from a network blip in every log and health surface. (An error is
  // usually followed by a close; the ended flag keeps onClose single-
  // fire, with the error path reporting no close info.)
  let outboundQueue: FederationOutboundQueue | undefined;
  let transportEnded = false;
  const onSocketClose = (code: number, reason: Buffer) => {
    notifyTransportEnded({ code, reason: reason.toString("utf8") });
  };
  const onSocketError = () => notifyTransportEnded();
  function notifyTransportEnded(info?: { code: number; reason: string }): void {
    if (transportEnded) return;
    transportEnded = true;
    outboundQueue?.dispose(new Error("Federation connection closed while sending."));
    socket.off("close", onSocketClose);
    socket.off("error", onSocketError);
    params.onClose?.(info);
  }
  socket.once("close", onSocketClose);
  socket.once("error", onSocketError);

  // Client-side liveness probes (the ssh ServerAliveInterval direction):
  // a gateway whose link died silently is terminated, which fires onClose
  // and hands control to the caller's reconnect loop.
  new FederationSocketKeepalive(socket, {
    intervalMs: params.keepaliveIntervalMs ?? FEDERATION_KEEPALIVE_INTERVAL_MS,
    onDead: () => {
      log.warn("federation gateway failed keepalive; terminating socket");
      socket.terminate();
    },
  });

  // Phase 3 starts only after the runtime can authorize incoming envelopes.
  // The frame reader already owns and queues frames received during auth.
  let receiving = false;
  const startReceiving = () => {
    if (receiving || transportEnded) return;
    receiving = true;
    void receiveEnvelopes();
  };
  async function receiveEnvelopes(): Promise<void> {
    for (;;) {
      let frame: Buffer;
      try {
        frame = await reader.next();
      } catch {
        return;
      }
      let message: FederationSocketMessage | undefined;
      try {
        message = decodeFrame(frame, transport, {
          compressionEnabled,
          maxDecodedBytes:
            params.maxDecodedFrameBytes ?? FEDERATION_MAX_DECODED_FRAME_BYTES,
        });
      } catch (error) {
        closeAfterFrameDecodeFailure(socket, error);
        return;
      }
      if (message?.kind === "envelope") {
        observeReceivedEnvelope(message.envelope, frame.byteLength, diagnosticsContext);
        params.onEnvelopeTransfer?.({
          direction: "received",
          byteCount: frame.byteLength,
          dataByteCount: envelopeDataBytes.get(message.envelope)!,
          envelope: message.envelope,
        });
        params.onEnvelope?.(message.envelope);
      }
    }
  }
  if (!params.deferReceiving) startReceiving();

  outboundQueue = new FederationOutboundQueue(
    socket,
    (envelope) => {
      const byteCount = sendFrame(
        socket,
        { kind: "envelope", envelope },
        transport,
        { compressionEnabled, maxFrameBytes, maxDecodedFrameBytes: params.maxDecodedFrameBytes },
        diagnosticsContext,
      );
      if (byteCount > 0) {
        params.onEnvelopeTransfer?.({
          direction: "sent", byteCount,
          dataByteCount: envelopeDataBytes.get(envelope)!, envelope,
        });
      }
    },
    () => waitForFederationSendCapacity(socket, 0),
  );
  const clientOutboundQueue = outboundQueue;
  return {
    startReceiving,
    sessionId: accepted.sessionId,
    peerDirectoryPaging: accepted.peerDirectoryPaging === true,
    peerDirectoryDelta: accepted.peerDirectoryPaging === true && accepted.peerDirectoryDelta === true,
    navigationQueryProtocol:
      accepted.navigationQueryProtocol === 2 ? 2 : undefined,
    resourceCheckoutProtocol: accepted.resourceCheckoutProtocol === 2 ? 2 : undefined,
    // The signature above covered the raw list; narrow to capabilities
    // THIS build understands only after it verified, so a newer gateway
    // granting a capability we predate is ignored, not fatal.
    capabilities: acceptedCapabilities,
    sendEnvelope: (envelope, callbacks) => { clientOutboundQueue.send(envelope, callbacks); },
    cancelEnvelope: (envelopeId) => clientOutboundQueue.cancel(envelopeId),
    sendEnvelopeWithBackpressure: async (envelope) => {
      const byteCount = await sendFrameWithBackpressure(
        socket,
        { kind: "envelope", envelope },
        transport,
        { compressionEnabled, maxFrameBytes, maxDecodedFrameBytes: params.maxDecodedFrameBytes },
        diagnosticsContext,
      );
      if (byteCount > 0) {
        params.onEnvelopeTransfer?.({
          direction: "sent", byteCount,
          dataByteCount: envelopeDataBytes.get(envelope)!, envelope,
        });
      }
    },
    close: () => socket.close(),
  };
}

// A race-free, ordered reader over a WebSocket's discrete messages. Attaching
// it before any await guarantees no frame is dropped between socket events and
// the next read — important because the Noise handshake and auth exchange must
// consume frames in a strict order.
class FederationFrameReader {
  private queue: (Buffer | undefined)[] = [];
  private head = 0;
  private pending?: { resolve: (frame: Buffer) => void; reject: (error: Error) => void };
  private failure?: Error;

  constructor(socket: WebSocket) {
    socket.on("message", (raw) => this.push(rawDataToBuffer(raw)));
    socket.once("close", () => this.fail(new Error("Federation socket closed")));
    socket.once("error", (error) =>
      this.fail(error instanceof Error ? error : new Error(String(error))),
    );
  }

  private push(frame: Buffer): void {
    if (this.pending) {
      const { resolve } = this.pending;
      this.pending = undefined;
      resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    if (this.pending) {
      const { reject } = this.pending;
      this.pending = undefined;
      reject(error);
    }
  }

  next(): Promise<Buffer> {
    if (this.head < this.queue.length) {
      const frame = this.queue[this.head]!;
      // Release the payload immediately. Compact at most once per half
      // drained, including while new frames arrive behind the backlog.
      this.queue[this.head++] = undefined;
      if (this.head === this.queue.length) {
        this.queue.length = 0;
        this.head = 0;
      } else if (this.head >= 64 && this.head * 2 >= this.queue.length) {
        this.queue = this.queue.slice(this.head);
        this.head = 0;
      }
      return Promise.resolve(frame);
    }
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }
}

function rawDataToBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw as ArrayBuffer);
}

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    const cleanup = () => {
      socket.off("open", onOpen);
      socket.off("error", onError);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
  });
}

/**
 * Sends one frame and returns its wire byte length (post-encryption),
 * 0 when the socket was not open. The return value feeds the transfer
 * taps, which count what actually goes on the wire so payload-format
 * changes (compression) read as real savings.
 */
function sendFrame(
  socket: WebSocket,
  message: FederationSocketMessage,
  transport?: NoiseTransport,
  options?: { compressionEnabled?: boolean; maxFrameBytes?: number; maxDecodedFrameBytes?: number },
  context?: EnvelopeDiagnosticsContext,
): number {
  if (socket.readyState !== WebSocket.OPEN) return 0;
  if (message.kind === "envelope") context?.diagnostics.observe(message.envelope);
  if (message.kind === "envelope" && message.envelope.kind === "request"
    && (message.envelope.method === "backend.searchNavigationThreads"
      || message.envelope.method === "backend.searchFederatedThreads")) {
    log.info("federation search request queued for send", envelopeLogFields(message.envelope, context));
  }
  const socketPayload = encodeFederationSocketPayload(message);
  const maxDecodedFrameBytes =
    options?.maxDecodedFrameBytes ?? FEDERATION_MAX_DECODED_FRAME_BYTES;
  // Reject locally before compression or advancing the Noise nonce. A small
  // wire frame can still exceed the receiver's logical-message ceiling.
  if (socketPayload.byteLength > maxDecodedFrameBytes) {
    throw new FederationFrameTooLargeError(socketPayload.byteLength, maxDecodedFrameBytes);
  }
  const payload = encodeFederationFramePayload({
    json: socketPayload,
    compressionEnabled: (options?.compressionEnabled ?? false)
      && !(message.kind === "envelope" && message.envelope.kind === "blob_chunk"),
  });
  const maxFrameBytes = options?.maxFrameBytes ?? FEDERATION_MAX_FRAME_BYTES;
  const wireByteLength = transport
    ? transport.encryptedByteLength(payload.byteLength)
    : payload.byteLength;
  if (wireByteLength > maxFrameBytes) {
    const envelope = message.kind === "envelope" ? message.envelope : undefined;
    log.error("federation frame exceeds configured send limit", {
      byteCount: wireByteLength,
      maxFrameBytes,
      messageKind: message.kind,
      ...(envelope ? envelopeLogFields(envelope, context) : {}),
    });
    throw new FederationFrameTooLargeError(wireByteLength, maxFrameBytes);
  }
  const envelope = message.kind === "envelope" ? message.envelope : undefined;
  const fields = { byteCount: wireByteLength, dataByteCount: envelope ? envelopeDataBytes.get(envelope) : undefined,
    messageKind: message.kind, ...(envelope ? envelopeMetadataFields(envelope, context) : {}) };
  recordFederationTraffic("sent", fields);
  const captureUntil = federationTrafficCaptureUntil();
  if (captureUntil || wireByteLength >= FEDERATION_LARGE_FRAME_LOG_BYTES) {
    log.info(captureUntil ? "federation captured frame queued for send" : "large federation frame queued for send", {
      ...fields,
      ...(envelope ? envelopeLabelFields(envelope, context) : {}),
      ...(envelope ? describeLargeThreadReadResult(envelope) : {}),
      ...(envelope ? describeLargeBackendEvent(envelope) : {}),
    });
  }
  const wire = transport ? transport.encrypt(payload) : payload;
  socket.send(wire, {
    compress: false,
  });
  return wire.byteLength;
}

async function sendFrameWithBackpressure(
  socket: WebSocket,
  message: FederationSocketMessage,
  transport?: NoiseTransport,
  options?: { compressionEnabled?: boolean; maxFrameBytes?: number; maxDecodedFrameBytes?: number },
  context?: EnvelopeDiagnosticsContext,
): Promise<number> {
  const bulk = message.kind === "envelope" && message.envelope.kind === "blob_chunk";
  if (!bulk) {
    await waitForFederationSendCapacity(socket);
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Federation connection closed while sending.");
    return sendFrame(socket, message, transport, options, context);
  }
  return await scheduleFederationBlob(socket, async () => {
    // Keep at most one chunk ahead of a newly queued control frame. All blob
    // producers share this queue, including gateway relays and composer images.
    await waitForFederationSendCapacity(socket, 0);
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Federation connection closed while sending a blob.");
    return sendFrame(socket, message, transport, options, context);
  });
}

const blobSendTails = new WeakMap<object, Promise<unknown>>();

/** One blob at a time per socket, yielding to control traffic between chunks. */
export async function scheduleFederationBlob<T>(socket: object, send: () => Promise<T>): Promise<T> {
  const previous = blobSendTails.get(socket) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return await send();
  });
  blobSendTails.set(socket, next);
  try { return await next; } finally {
    if (blobSendTails.get(socket) === next) blobSendTails.delete(socket);
  }
}

/** The ws client's underlying TCP or TLS socket: ws keeps it on `_socket`. */
type FederationRawSocket = {
  once(event: "drain" | "close", listener: () => void): unknown;
  off(event: "drain" | "close", listener: () => void): unknown;
  writableNeedDrain?: boolean;
};

/**
 * Wait until the WebSocket buffer is at or below the high-water mark. When the
 * underlying socket has `writableNeedDrain !== false`, ws wrote to a full TCP
 * socket that will emit `drain` as it empties; wait for that rather than
 * polling. When buffered bytes sit below Node's `writableHighWaterMark`
 * (`writableNeedDrain === false`, where `drain` will never fire) or `_socket`
 * is absent (a test double), poll instead.
 */
export async function waitForFederationSendCapacity(
  socket: Pick<WebSocket, "bufferedAmount" | "readyState"> & { _socket?: FederationRawSocket | null },
  highWaterBytes = FEDERATION_SEND_BUFFER_HIGH_WATER_BYTES,
): Promise<void> {
  while (
    socket.readyState === WebSocket.OPEN
    && socket.bufferedAmount > highWaterBytes
  ) {
    const raw = socket._socket;
    if (raw && raw.writableNeedDrain !== false) {
      await drainOf(raw);
      continue;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FEDERATION_SEND_BUFFER_POLL_MS);
      timer.unref?.();
    });
  }
}

/** One wait per raw socket, so many waiting senders add no listeners of their own. */
const pendingDrains = new WeakMap<FederationRawSocket, Promise<void>>();

function drainOf(raw: FederationRawSocket): Promise<void> {
  let pending = pendingDrains.get(raw);
  if (pending) return pending;
  pending = new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      raw.off("drain", done);
      raw.off("close", done);
      pendingDrains.delete(raw);
      resolve();
    };
    // Only a guard against a missed event.
    const timer = setTimeout(done, FEDERATION_SEND_BUFFER_DRAIN_GUARD_MS);
    timer.unref?.();
    raw.once("drain", done);
    raw.once("close", done);
  });
  pendingDrains.set(raw, pending);
  return pending;
}

function closeAfterFrameAuthenticationFailure(socket: WebSocket): void {
  log.warn("encrypted federation frame authentication failed; closing session");
  socket.close(1008, "Encrypted federation frame authentication failed");
}

function closeAfterFrameDecodeFailure(socket: WebSocket, error: unknown): void {
  if (!(error instanceof FederationFrameCompressionError)) {
    closeAfterFrameAuthenticationFailure(socket);
    return;
  }
  const oversized = error.message.includes("exceeds the configured limit");
  log.warn("compressed federation frame rejected", {
    reason: error.message,
  });
  socket.close(
    oversized ? 1009 : 1008,
    oversized
      ? "Federation decoded frame exceeds the configured limit"
      : "Invalid compressed federation frame",
  );
}

function decodeFrame(
  frame: Buffer,
  transport?: NoiseTransport,
  options?: {
    compressionEnabled?: boolean;
    maxDecodedBytes?: number;
  },
): FederationSocketMessage | undefined {
  let payload = frame;
  if (transport) {
    try {
      payload = transport.decrypt(frame);
    } catch {
      throw new FederationFrameAuthenticationError();
    }
  }
  const socketPayload = decodeFederationFramePayload({
    frame: payload,
    compressionEnabled: options?.compressionEnabled ?? false,
    maxDecodedBytes: options?.maxDecodedBytes,
  });
  return decodeFederationSocketPayload(socketPayload);
}

// Weak keys never extend envelope lifetime. Capture the serialization length at
// the codec boundary, before #1255's compression and Noise encryption. On receive
// this runs after decompression. No second JSON serialization is necessary.
const envelopeDataBytes = new WeakMap<FederationProtocolEnvelope, number>();

function encodeFederationSocketPayload(message: FederationSocketMessage): Buffer {
  const payload = encodeRawFederationSocketPayload(message);
  if (message.kind === "envelope") envelopeDataBytes.set(message.envelope, payload.byteLength);
  return payload;
}

function encodeRawFederationSocketPayload(
  message: FederationSocketMessage,
): Buffer {
  if (
    message.kind !== "envelope"
    || !isBinaryEnvelope(message.envelope)
  ) {
    return Buffer.from(JSON.stringify(message), "utf8");
  }
  const { data, ...headerEnvelope } = message.envelope;
  const header = Buffer.from(
    JSON.stringify({ kind: "envelope", envelope: headerEnvelope }),
    "utf8",
  );
  if (header.byteLength > FEDERATION_BLOB_FRAME_MAX_HEADER_BYTES) {
    throw new Error("Federation blob frame header is too large.");
  }
  const prefix = Buffer.allocUnsafe(FEDERATION_BLOB_FRAME_PREFIX_BYTES);
  FEDERATION_BLOB_FRAME_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(header.byteLength, FEDERATION_BLOB_FRAME_MAGIC.byteLength);
  return Buffer.concat([prefix, header, data]);
}

function decodeFederationSocketPayload(payload: Buffer): FederationSocketMessage | undefined {
  const message = decodeRawFederationSocketPayload(payload);
  if (message?.kind === "envelope") envelopeDataBytes.set(message.envelope, payload.byteLength);
  return message;
}

function decodeRawFederationSocketPayload(
  payload: Buffer,
): FederationSocketMessage | undefined {
  if (
    payload.byteLength >= FEDERATION_BLOB_FRAME_PREFIX_BYTES
    && payload.subarray(0, FEDERATION_BLOB_FRAME_MAGIC.byteLength)
      .equals(FEDERATION_BLOB_FRAME_MAGIC)
  ) {
    return decodeFederationBlobSocketPayload(payload);
  }
  try {
    const parsed = JSON.parse(
      payload.toString("utf8"),
    ) as Partial<FederationSocketMessage>;
    if (
      parsed.kind === "transport.hello"
      && isTransportHelloMessage(parsed)
    ) {
      return parsed;
    }
    if (parsed.kind === "auth" && isAuthMessage(parsed)) return parsed;
    if (parsed.kind === "auth.challenge" && isChallengeMessage(parsed)) return parsed;
    if (parsed.kind === "auth.accepted" && isAcceptedMessage(parsed)) return parsed;
    if (parsed.kind === "auth.rejected" && parsed.failure) {
      return parsed as FederationSocketRejectedMessage;
    }
    if (
      parsed.kind === "envelope"
      && parsed.envelope
      && !isBinaryEnvelope(parsed.envelope)
    ) {
      return parsed as FederationSocketEnvelopeMessage;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function decodeFederationBlobSocketPayload(
  payload: Buffer,
): FederationSocketMessage | undefined {
  const headerLength = payload.readUInt32BE(
    FEDERATION_BLOB_FRAME_MAGIC.byteLength,
  );
  if (
    headerLength <= 0
    || headerLength > FEDERATION_BLOB_FRAME_MAX_HEADER_BYTES
    || FEDERATION_BLOB_FRAME_PREFIX_BYTES + headerLength > payload.byteLength
  ) {
    return undefined;
  }
  try {
    const header = JSON.parse(
      payload
        .subarray(
          FEDERATION_BLOB_FRAME_PREFIX_BYTES,
          FEDERATION_BLOB_FRAME_PREFIX_BYTES + headerLength,
        )
        .toString("utf8"),
    ) as Partial<FederationSocketEnvelopeMessage>;
    if (
      header.kind !== "envelope"
      || !header.envelope
      || !isBinaryEnvelope(header.envelope)
      || Object.hasOwn(header.envelope, "data")
    ) {
      return undefined;
    }
    return {
      kind: "envelope",
      envelope: {
        ...header.envelope,
        data: payload.subarray(
          FEDERATION_BLOB_FRAME_PREFIX_BYTES + headerLength,
        ),
      },
    } as FederationSocketEnvelopeMessage;
  } catch {
    return undefined;
  }
}

export const federationEnvelopeCodec = {
  encodeEnvelope(envelope: FederationProtocolEnvelope): Buffer {
    return encodeFederationSocketPayload({ kind: "envelope", envelope });
  },
  decodeEnvelope(payload: Buffer): FederationProtocolEnvelope | undefined {
    const decoded = decodeFederationSocketPayload(payload);
    return decoded?.kind === "envelope" ? decoded.envelope : undefined;
  },
};

export const federationTransportCodecForTest = federationEnvelopeCodec;

class FederationFrameAuthenticationError extends Error {
  constructor() {
    super("Encrypted federation frame authentication failed");
    this.name = "FederationFrameAuthenticationError";
  }
}

function isTransportHelloMessage(
  value: Partial<FederationSocketTransportHelloMessage>,
): value is FederationSocketTransportHelloMessage {
  return (
    value.kind === "transport.hello"
    && typeof value.transportVersion === "number"
    && typeof value.protocolVersion === "number"
    && value.encryption === FEDERATION_NOISE_TRANSPORT
  );
}

/**
 * Forward-compatibility seam: a newer build may advertise capability
 * names this build has never heard of. Those must not read as a
 * malformed frame — rejecting the auth exchange over an unknown name
 * would make every future capability addition a breaking protocol
 * change. Frames validate structurally (a list of strings) and carry
 * the RAW list through signature verification (both proofs sign the
 * list as transmitted); consumers narrow to known capabilities with
 * `knownCapabilities` only after signatures check out.
 */
function isCapabilityNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value)
    && value.every((entry) => typeof entry === "string")
  );
}

function knownCapabilities(
  value: readonly string[],
): FederationCapability[] {
  return filterKnownFederationCapabilities(value);
}

function isAuthMessage(value: Partial<FederationSocketAuthMessage>): value is FederationSocketAuthMessage {
  return (
    value.kind === "auth" &&
    (value.mode === "enroll" || value.mode === "reconnect") &&
    typeof value.gatewayInstanceId === "string" &&
    typeof value.peerInstanceId === "string" &&
    typeof value.protocolVersion === "number" &&
    typeof value.nonce === "string" &&
    typeof value.signatureBase64 === "string" &&
    isCapabilityNameList(value.capabilities)
  );
}

function isChallengeMessage(
  value: Partial<FederationSocketChallengeMessage>,
): value is FederationSocketChallengeMessage {
  return (
    value.kind === "auth.challenge" &&
    typeof value.gatewayInstanceId === "string" &&
    typeof value.gatewayPublicKeyPem === "string" &&
    typeof value.protocolVersion === "number" &&
    typeof value.nonce === "string" &&
    typeof value.signatureBase64 === "string"
  );
}

function isAcceptedMessage(
  value: Partial<FederationSocketAcceptedMessage>,
): value is FederationSocketAcceptedMessage {
  return (
    value.kind === "auth.accepted" &&
    typeof value.gatewayInstanceId === "string" &&
    typeof value.sessionId === "string" &&
    typeof value.protocolVersion === "number" &&
    typeof value.nonce === "string" &&
    typeof value.signatureBase64 === "string" &&
    isCapabilityNameList(value.capabilities)
  );
}
