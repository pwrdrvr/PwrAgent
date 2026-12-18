import { decodeFederationInvite } from "@pwragent/federation/federation-enrollment";
import {
  FederationPairingSessions,
  probePairingHello,
  runFederationPairingHandshake,
  type PairingFetch,
  type PairingHelloProbeResult,
} from "@pwragent/federation/federation-pairing";
import type { CloudflareOriginProbes } from "@pwragent/federation/cloudflare-origin-probes";
import type {
  CheckFederationRoutesResponse,
  ClaimFederationPairingRequest,
  ClaimFederationPairingResponse,
  FederationEndpointStatus,
  FederationHealthStatus,
  FederationInstanceId,
  FederationPairCandidate,
  FederationPairClaimProgressEvent,
  FederationPairingEvent,
  FederationPairingSessionSnapshot,
  FederationPeerRole,
  FederationRouteCheckFailureReason,
  FederationRouteProbeKind,
  FederationRouteProbeResult,
  FederationRouteRemoteConfirmation,
  FederationTailscaleStatus,
  ListFederationPairCandidatesResponse,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_PAIRING_DEFAULT_PORT,
  FEDERATION_PAIRING_TTL_MS,
  normalizePairAddress,
  normalizePairingCode,
  parseFederationPairingUri,
} from "@pwragent/shared/federation-pairing";
import { redactFederationDiagnostic } from "./federation-redaction";
import type { TailscaleOnlinePeer, TailscaleOnlinePeersResult } from "./federation-tailscale";

const CANDIDATE_MAX_PROBED_PEERS = 16;
const CANDIDATE_PROBE_CONCURRENCY = 8;
const CANDIDATE_PROBE_PER_REQUEST_MS = 1_500;
const CANDIDATE_PROBE_TOTAL_MS = 3_000;
const CLAIM_HELLO_PER_REQUEST_MS = 3_000;
const CLAIM_HELLO_TOTAL_MS = 6_000;
const CLAIM_CONNECT_WAIT_MS = 10_000;
const CLAIM_CONNECT_POLL_MS = 200;
const ROUTE_CHECK_TIMEOUT_MS = 3_000;
const ROUTE_CHECK_CACHE_TTL_MS = 60_000;

const MOBILE_OS_NAMES = new Set(["ios", "android"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

type CachedCandidate = {
  id: string;
  hostName: string;
  probeUrls: string[];
};

export type PairingRequestHeadersResult =
  | { ok: true; headers?: Record<string, string> }
  | { ok: false; errorCode: "auth-required"; reason?: string };

export type PeerRouteProbeTargetResult = {
  url: string;
  status: number | "error";
  proof?: string;
  reason?: FederationRouteCheckFailureReason;
};

export type PeerRouteProbeResponse = {
  peerId: FederationInstanceId;
  peerLabel: string;
  results: PeerRouteProbeTargetResult[];
};

const PEER_ROUTE_PROBE_MAX_TARGETS = 4;
const PEER_ROUTE_PROBE_TIMEOUT_MS = 2_000;
const PEER_ROUTE_PROBE_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const PEER_ROUTE_PROBE_ALLOWED_PATHS = new Set(["/", "/pwragent-federation"]);

function normalizeHostForProbeAllowlist(host: string): string {
  const lower = host.trim().toLowerCase().replace(/\.+$/, "");
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function parseIpv4Octets(ipv4: string): [number, number, number, number] | undefined {
  const parts = ipv4.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function isDisallowedIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return a === 0 || a === 127 || (a === 169 && b === 254);
}

function isDisallowedIpv4Host(ipv4: string): boolean {
  const octets = parseIpv4Octets(ipv4);
  return octets ? isDisallowedIpv4Octets(octets) : false;
}

/**
 * Parses an IPv6 literal (with optional `::` compression and optional trailing
 * dotted IPv4) into its canonical 8 x 16-bit hextets.
 */
function parseIpv6Hextets(raw: string): number[] | undefined {
  if (!raw.includes(":")) return undefined;
  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(":");
    const result: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes(".")) {
        const octets = parseIpv4Octets(token);
        if (!octets) return undefined;
        result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        result.push(Number.parseInt(token, 16));
      }
    }
    return result;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSide(doubleColonParts[0]!, true);
    return hextets && hextets.length === 8 ? hextets : undefined;
  }

  const left = parseSide(doubleColonParts[0]!, false);
  const right = parseSide(doubleColonParts[1]!, true);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6Hextets(h: readonly number[]): boolean {
  if (h.length !== 8) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Unspecified `::` and loopback `::1`.
  const allLeadingZero6 =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (allLeadingZero6 && h6 === 0 && (h7 === 0 || h7 === 1)) {
    return true;
  }
  // Link-local `fe80::/10` and multicast `ff00::/8`.
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xff00) === 0xff00) {
    return true;
  }
  // Embedded IPv4 in IPv4-mapped (`::ffff:0:0/96`), SIIT (`::ffff:0:0:0/96`),
  // or deprecated IPv4-compatible (`::/96`).
  const isIpv4Mapped =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
  const isSiit =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0;
  const isIpv4Compatible = allLeadingZero6 && (h6 !== 0 || h7 > 1);
  if (isIpv4Mapped || isSiit || isIpv4Compatible) {
    const embedded: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    ];
    if (isDisallowedIpv4Octets(embedded)) {
      return true;
    }
  }
  return false;
}

function isDisallowedRemoteProbeHost(host: string): boolean {
  const normalized = normalizeHostForProbeAllowlist(host);
  if (
    !normalized
    || normalized === "localhost"
    || normalized.endsWith(".localhost")
  ) {
    return true;
  }
  if (isDisallowedIpv4Host(normalized)) {
    return true;
  }
  const ipv6 = parseIpv6Hextets(normalized);
  if (ipv6) {
    return isDisallowedIpv6Hextets(ipv6);
  }
  return false;
}

function effectivePortForProtocol(protocol: "http:" | "https:", rawPort: string): string {
  if (rawPort) return rawPort;
  return protocol === "https:" ? "443" : "80";
}

/**
 * Validates that a peer-requested route probe URL is strictly scoped to one of
 * the peer's already-known gateway `(protocol, host, port)` tuples and exact
 * security-probe path, preventing SSRF to loopback, IPv4-mapped IPv6,
 * `*.localhost`, link-local metadata, arbitrary ports, or third-party hosts.
 */
export function isAllowedPeerRouteProbeTarget(params: {
  url: string;
  allowedGatewayEndpoints: readonly string[];
}): boolean {
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  const trimmedPath =
    parsed.pathname.length > 1 && parsed.pathname.endsWith("/")
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname;
  if (!PEER_ROUTE_PROBE_ALLOWED_PATHS.has(trimmedPath)) {
    return false;
  }
  const targetHost = normalizeHostForProbeAllowlist(parsed.hostname);
  if (isDisallowedRemoteProbeHost(targetHost)) {
    return false;
  }
  const targetProtocol = parsed.protocol;
  const targetPort = effectivePortForProtocol(targetProtocol, parsed.port);

  for (const endpoint of params.allowedGatewayEndpoints) {
    let ep: URL;
    try {
      ep = new URL(endpoint);
    } catch {
      continue;
    }
    const epProtocol =
      ep.protocol === "ws:" || ep.protocol === "http:"
        ? "http:"
        : ep.protocol === "wss:" || ep.protocol === "https:"
          ? "https:"
          : undefined;
    if (!epProtocol || epProtocol !== targetProtocol) continue;
    const epHost = normalizeHostForProbeAllowlist(ep.hostname);
    if (!epHost || isDisallowedRemoteProbeHost(epHost) || epHost !== targetHost) {
      continue;
    }
    const epPort = effectivePortForProtocol(epProtocol, ep.port);
    if (epPort !== targetPort) continue;

    if (epProtocol === "http:") {
      if (trimmedPath === "/") return true;
      continue;
    }
    const epPath =
      ep.pathname.length > 1 && ep.pathname.endsWith("/")
        ? ep.pathname.slice(0, -1)
        : ep.pathname;
    if (epPath === "/pwragent-federation") {
      if (trimmedPath === "/pwragent-federation") return true;
    } else if (trimmedPath === "/" || trimmedPath === "/pwragent-federation") {
      return true;
    }
  }
  return false;
}

/**
 * Executes a gateway-requested `federation.probeRoute.v1` off-host check on a
 * connected peer. Only probes targets whose `(protocol, host, port, path)`
 * match the peer's already-known gateway endpoints; never sends cookies or auth
 * headers.
 */
export async function executePeerRouteProbeRequest(params: {
  probeId: unknown;
  targets: unknown;
  allowedGatewayEndpoints: readonly string[];
  fetchImpl?: PairingFetch;
  timeoutMs?: number;
}): Promise<{ results: PeerRouteProbeTargetResult[] }> {
  if (
    typeof params.probeId !== "string"
    || !PEER_ROUTE_PROBE_ID_PATTERN.test(params.probeId)
    || !Array.isArray(params.targets)
  ) {
    return { results: [] };
  }
  const probeId = params.probeId;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.min(params.timeoutMs ?? PEER_ROUTE_PROBE_TIMEOUT_MS, 5_000);
  const validUrls: string[] = [];
  for (const item of params.targets.slice(0, PEER_ROUTE_PROBE_MAX_TARGETS)) {
    const url =
      item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string"
        ? (item as { url: string }).url
        : undefined;
    if (
      url
      && !validUrls.includes(url)
      && isAllowedPeerRouteProbeTarget({
        url,
        allowedGatewayEndpoints: params.allowedGatewayEndpoints,
      })
    ) {
      validUrls.push(url);
    }
  }
  if (validUrls.length === 0) {
    return { results: [] };
  }
  const results = await Promise.all(
    validUrls.map(async (url): Promise<PeerRouteProbeTargetResult> => {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("timeout")),
        timeoutMs,
      );
      try {
        const response = await fetchImpl(url, {
          method: "GET",
          headers: {
            "X-PwrAgent-Security-Probe": probeId,
          },
          redirect: "manual",
          signal: controller.signal,
        });
        const proof = response.headers.get("X-PwrAgent-Probe-Proof")?.trim() || undefined;
        return {
          url,
          status: response.status,
          ...(proof ? { proof } : {}),
        };
      } catch (error) {
        return {
          url,
          status: "error",
          reason: classifyRouteProbeFailure(error),
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { results };
}

export type FederationPairingServiceOptions = {
  generateInvite: (params: {
    permissionRole: FederationPeerRole;
    ttlMs: number;
  }) => Promise<{ invite: string; expiresAt: number; enrollmentId: string }>;
  revokeEnrollment: (enrollmentId: string) => Promise<void>;
  importInvite: (invite: string) => Promise<{
    accepted: boolean;
    gatewayInstanceId: FederationInstanceId;
    gatewayUrl: string;
    gatewayEndpoints: string[];
  }>;
  readHealth: () => Promise<FederationHealthStatus>;
  readTailscaleStatus: () => Promise<{
    status: FederationTailscaleStatus;
    advertisedEndpointsPreview?: string[];
  }>;
  listOnlineTailscalePeers: () => Promise<TailscaleOnlinePeersResult>;
  readListenConfig: () => {
    mode: string;
    listenHost: string;
    listenPort: number;
  };
  getGatewaySecurityProbes: () => CloudflareOriginProbes | undefined;
  /**
   * Optional edge auth header resolver for HTTPS pairing requests (e.g.
   * Cloudflare Access OAuth Bearer token or Service Token scoped strictly to
   * the designated Cloudflare endpoint).
   */
  resolvePairingRequestHeaders?: (
    url: string,
  ) => Promise<PairingRequestHeadersResult | undefined>;
  /**
   * Optional off-host route verification via an already-connected peer.
   * Returns raw status + echoed `X-PwrAgent-Probe-Proof` headers so this
   * gateway can cryptographically verify the armed probe proof.
   */
  requestPeerRouteProbe?: (params: {
    probeId: string;
    targets: Array<{ kind: FederationRouteProbeKind; url: string }>;
  }) => Promise<PeerRouteProbeResponse | undefined>;
  fetchImpl?: PairingFetch;
  now?: () => number;
  connectWaitMs?: number;
  connectPollMs?: number;
  pairingSessions?: FederationPairingSessions;
  onPairingEvent?: (event: FederationPairingEvent) => void;
  onClaimProgress?: (event: FederationPairClaimProgressEvent) => void;
};

function isMobileOs(os: string | undefined): boolean {
  return Boolean(os && MOBILE_OS_NAMES.has(os.trim().toLowerCase()));
}

function isDesktopOs(os: string | undefined): boolean {
  if (!os) return false;
  const lower = os.trim().toLowerCase();
  return (
    lower === "macos"
    || lower === "darwin"
    || lower === "linux"
    || lower === "windows"
    || lower === "win32"
  );
}

function peerProbeUrls(peer: TailscaleOnlinePeer): string[] {
  const urls: string[] = [];
  if (peer.ipv4) {
    urls.push(`http://${peer.ipv4}:${FEDERATION_PAIRING_DEFAULT_PORT}/pwragent-pair`);
  }
  if (peer.dnsName) {
    urls.push(`https://${peer.dnsName}/pwragent-federation/pair`);
  }
  return urls;
}

function displayHostFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host;
  } catch {
    return url;
  }
}

function isPrivateLanIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function firstLanIpv4FromPreview(
  preview: readonly string[] | undefined,
  tailnetIPv4: string | undefined,
): string | undefined {
  if (!preview) return undefined;
  for (const endpoint of preview) {
    try {
      const parsed = new URL(endpoint);
      const host = parsed.hostname;
      if (host !== tailnetIPv4 && isPrivateLanIpv4(host)) {
        return host;
      }
    } catch {
      // Ignore unparseable entries.
    }
  }
  return undefined;
}

export function classifyRouteProbeFailure(error: unknown): FederationRouteCheckFailureReason {
  const text = (
    error instanceof Error
      ? `${error.name} ${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`
      : String(error)
  ).toLowerCase();
  if (text.includes("timeout") || text.includes("abort") || text.includes("etimedout")) {
    return "timeout";
  }
  if (
    text.includes("cert")
    || text.includes("tls")
    || text.includes("ssl")
    || text.includes("unable_to_verify")
    || text.includes("self_signed")
    || text.includes("err_tls")
  ) {
    return "tls";
  }
  if (text.includes("econnrefused") || text.includes("econnreset") || text.includes("refused")) {
    return "refused";
  }
  return "error";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export class FederationPairingService {
  readonly sessions: FederationPairingSessions;
  private readonly options: FederationPairingServiceOptions;
  private readonly now: () => number;
  private readonly fetchImpl: PairingFetch;
  private readonly cachedCandidates = new Map<string, CachedCandidate>();
  private lastTailnetSuffix?: string;
  private inFlightCandidateList?: Promise<ListFederationPairCandidatesResponse>;
  private inFlightRouteCheck?: Promise<CheckFederationRoutesResponse>;
  private routeCheckCache?: {
    key: string;
    cachedAt: number;
    expiresAt: number;
    response: CheckFederationRoutesResponse;
  };
  private probeGeneration = 0;
  private routeCheckSeq = 0;
  private sessionGeneration = 0;
  private inFlightStarts = 0;

  constructor(options: FederationPairingServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sessions =
      options.pairingSessions
      ?? new FederationPairingSessions({
        now: this.now,
        onEvent: options.onPairingEvent,
      });
    if (options.pairingSessions && options.onPairingEvent) {
      this.sessions.subscribe(options.onPairingEvent);
    }
  }

  invalidateRouteCheckCache(): void {
    this.probeGeneration += 1;
    this.routeCheckSeq += 1;
    this.routeCheckCache = undefined;
    this.inFlightRouteCheck = undefined;
  }

  async startPairing(params?: {
    connectEndpoint?: string;
    permissionRole?: FederationPeerRole;
  }): Promise<{
    session: FederationPairingSessionSnapshot;
    fullInvite: string;
  }> {
    const permissionRole: FederationPeerRole =
      !params?.connectEndpoint && params?.permissionRole === "full" ? "full" : "contained";
    if (params?.connectEndpoint) {
      const current = this.sessions.getSnapshot().session;
      if (this.inFlightStarts || current?.state === "open" || current?.state === "claimed") {
        throw new Error("Finish or stop the current pairing before opening another code.");
      }
    }
    const generation = ++this.sessionGeneration;
    this.inFlightStarts += 1;
    let minted: Awaited<ReturnType<FederationPairingServiceOptions["generateInvite"]>>;
    try {
      minted = await this.options.generateInvite({
        permissionRole,
        ttlMs: FEDERATION_PAIRING_TTL_MS,
      });
    } finally {
      this.inFlightStarts = Math.max(0, this.inFlightStarts - 1);
    }

    if (this.sessionGeneration !== generation) {
      if (minted.enrollmentId) {
        void this.options.revokeEnrollment(minted.enrollmentId).catch(() => undefined);
      }
      throw new Error("Pairing was cancelled before the code opened.");
    }

    let started: ReturnType<FederationPairingSessions["start"]>;
    try {
      const decoded = decodeFederationInvite(minted.invite);
      started = this.sessions.start({
        connectEndpoint: params?.connectEndpoint,
        invite: decoded,
        permissionRole,
        enrollmentId: minted.enrollmentId,
      });
    } catch (error) {
      if (minted.enrollmentId) {
        void this.options.revokeEnrollment(minted.enrollmentId).catch(() => undefined);
      }
      throw error;
    }
    if (started.replacedEnrollmentId) {
      void this.options.revokeEnrollment(started.replacedEnrollmentId).catch(() => undefined);
    }
    return {
      session: started.session,
      fullInvite: started.fullInvite,
    };
  }

  async updatePairing(params: {
    permissionRole: FederationPeerRole;
  }): Promise<{
    session: FederationPairingSessionSnapshot;
    fullInvite: string;
  }> {
    const current = this.sessions.getSnapshot().session;
    if (!current || current.state !== "open") {
      throw new Error("No open pairing session to update.");
    }
    if (current.connectEndpoint) throw new Error("Connect codes grant contained access. Stop this code before changing access.");
    const expectedGeneration = ++this.sessionGeneration;
    const expectedSessionId = current.id;
    const remainingMs = Math.max(60_000, current.expiresAt - this.now());
    const minted = await this.options.generateInvite({
      permissionRole: params.permissionRole,
      ttlMs: remainingMs,
    });

    const latest = this.sessions.getSnapshot().session;
    if (
      this.sessionGeneration !== expectedGeneration
      || !latest
      || latest.id !== expectedSessionId
      || latest.state !== "open"
    ) {
      if (minted.enrollmentId) {
        void this.options.revokeEnrollment(minted.enrollmentId).catch(() => undefined);
      }
      throw new Error("No open pairing session to update.");
    }

    let updated: ReturnType<FederationPairingSessions["updateRole"]>;
    try {
      const decoded = decodeFederationInvite(minted.invite);
      updated = this.sessions.updateRole({
        invite: decoded,
        permissionRole: params.permissionRole,
        enrollmentId: minted.enrollmentId,
      });
    } catch (error) {
      if (minted.enrollmentId) {
        void this.options.revokeEnrollment(minted.enrollmentId).catch(() => undefined);
      }
      throw error;
    }
    if (updated.replacedEnrollmentId) {
      void this.options.revokeEnrollment(updated.replacedEnrollmentId).catch(() => undefined);
    }
    return {
      session: updated.session,
      fullInvite: updated.fullInvite,
    };
  }

  async cancelPairing(): Promise<{ cancelled: boolean }> {
    const hadInFlightStart = this.inFlightStarts > 0;
    this.sessionGeneration += 1;
    const result = this.sessions.cancel();
    if (result.cancelledEnrollmentId) {
      void this.options.revokeEnrollment(result.cancelledEnrollmentId).catch(() => undefined);
    }
    return { cancelled: result.cancelled || hadInFlightStart };
  }

  readPairing(): {
    session: FederationPairingSessionSnapshot | null;
    fullInvite?: string;
  } {
    return this.sessions.getSnapshot();
  }

  /**
   * Lists online Tailscale peers on demand and probes up to 16 desktop-first
   * peers (<= 32 HTTP hello requests total, concurrency 8, 3 s cap) to flag
   * devices currently showing a pairing code. Single-flight.
   */
  async listPairCandidates(): Promise<ListFederationPairCandidatesResponse> {
    if (this.inFlightCandidateList) {
      return await this.inFlightCandidateList;
    }
    const pending = this.listPairCandidatesUncached().finally(() => {
      if (this.inFlightCandidateList === pending) {
        this.inFlightCandidateList = undefined;
      }
    });
    this.inFlightCandidateList = pending;
    return await pending;
  }

  private async listPairCandidatesUncached(): Promise<ListFederationPairCandidatesResponse> {
    const listed = await this.options.listOnlineTailscalePeers();
    if (!listed.ok) {
      this.cachedCandidates.clear();
      return {
        candidates: [],
        offlineCount: 0,
        unavailable: {
          deviceState: listed.deviceState,
          ...(listed.diagnosticCode ? { diagnosticCode: listed.diagnosticCode } : {}),
          ...(listed.appVariant ? { appVariant: listed.appVariant } : {}),
        },
      };
    }

    this.lastTailnetSuffix = listed.magicDnsSuffix;

    // Order desktop OSes first for probing, skip mobile OSes from probing but
    // keep them listed.
    const probeOrder = listed.peers
      .map((peer, index) => ({ peer, index }))
      .filter(({ peer }) => !isMobileOs(peer.os))
      .sort((a, b) => {
        const aDesktop = isDesktopOs(a.peer.os) ? 0 : 1;
        const bDesktop = isDesktopOs(b.peer.os) ? 0 : 1;
        if (aDesktop !== bDesktop) return aDesktop - bDesktop;
        return a.peer.hostName.localeCompare(b.peer.hostName);
      })
      .slice(0, CANDIDATE_MAX_PROBED_PEERS);

    const showingByIndex = new Set<number>();
    const totalController = new AbortController();
    const totalTimer = setTimeout(
      () => totalController.abort(new Error("candidate-probe-timeout")),
      CANDIDATE_PROBE_TOTAL_MS,
    );
    try {
      const probeTasks: Array<{ index: number; url: string }> = [];
      for (const { peer, index } of probeOrder) {
        for (const url of peerProbeUrls(peer)) {
          probeTasks.push({ index, url });
        }
      }
      await mapWithConcurrency(
        probeTasks,
        CANDIDATE_PROBE_CONCURRENCY,
        async (task) => {
          if (showingByIndex.has(task.index) || totalController.signal.aborted) {
            return;
          }
          const result = await probePairingHello({
            baseUrl: task.url,
            fetchImpl: this.fetchImpl,
            timeoutMs: CANDIDATE_PROBE_PER_REQUEST_MS,
            signal: totalController.signal,
          });
          if (result.kind === "open") {
            showingByIndex.add(task.index);
          }
        },
      );
    } finally {
      clearTimeout(totalTimer);
    }

    this.cachedCandidates.clear();
    const candidates: FederationPairCandidate[] = listed.peers.map((peer, index) => {
      const id = `ts-peer-${index}`;
      const urls = peerProbeUrls(peer);
      this.cachedCandidates.set(id, {
        id,
        hostName: peer.hostName,
        probeUrls: urls,
      });
      return {
        id,
        hostName: peer.hostName,
        ...(peer.dnsName ? { dnsName: peer.dnsName } : {}),
        ...(peer.ipv4 ? { ipv4: peer.ipv4 } : {}),
        ...(peer.os ? { os: peer.os } : {}),
        showingCode: showingByIndex.has(index),
      };
    });

    candidates.sort((a, b) => {
      if (a.showingCode !== b.showingCode) {
        return a.showingCode ? -1 : 1;
      }
      return a.hostName.localeCompare(b.hostName);
    });

    return {
      candidates,
      offlineCount: listed.offlineCount,
      ...(listed.tailnetName ? { tailnetName: listed.tailnetName } : {}),
      ...(listed.magicDnsSuffix ? { magicDnsSuffix: listed.magicDnsSuffix } : {}),
    };
  }

  async claimPairing(
    request: ClaimFederationPairingRequest,
  ): Promise<ClaimFederationPairingResponse> {
    const normalizedCode = normalizePairingCode(request.code);
    if (normalizedCode.kind !== "code" || !normalizedCode.valid) {
      return { ok: false, errorCode: "bad-format" };
    }

    let candidateUrls: string[] = [];
    let hostLabel = "";
    if ("candidateId" in request.target) {
      const cached = this.cachedCandidates.get(request.target.candidateId);
      if (cached) {
        candidateUrls = cached.probeUrls;
        hostLabel = cached.hostName;
      } else if (request.target.hostName) {
        const normalizedAddr = normalizePairAddress(request.target.hostName, {
          tailnetSuffix: this.lastTailnetSuffix,
        });
        if (normalizedAddr.kind === "candidates") {
          candidateUrls = normalizedAddr.candidates;
          hostLabel = normalizedAddr.displayHost;
        }
      }
    } else {
      const rawAddress = request.target.address.trim();
      const parsedPairUri = parseFederationPairingUri(rawAddress);
      const effectiveAddress = parsedPairUri ? parsedPairUri.host : rawAddress;
      const normalizedAddr = normalizePairAddress(effectiveAddress, {
        tailnetSuffix: this.lastTailnetSuffix,
      });
      if (normalizedAddr.kind !== "candidates") {
        return {
          ok: false,
          errorCode: "unreachable",
          triedUrls: [],
          hostDisplay: effectiveAddress,
        };
      }
      candidateUrls = normalizedAddr.candidates;
      hostLabel = normalizedAddr.displayHost;
    }

    if (candidateUrls.length === 0) {
      return {
        ok: false,
        errorCode: "unreachable",
        triedUrls: [],
        hostDisplay: hostLabel,
      };
    }

    // Race candidate hellos in parallel: 3 s per candidate, 6 s total.
    const totalController = new AbortController();
    const totalTimer = setTimeout(
      () => totalController.abort(new Error("hello-timeout")),
      CLAIM_HELLO_TOTAL_MS,
    );
    let winningUrl: string | undefined;
    let winningHeaders: Record<string, string> | undefined;
    let probeResults: Array<{ url: string; result: PairingHelloProbeResult }>;
    try {
      let resolveFirstOpen: ((url: string) => void) | undefined;
      const firstOpenPromise = new Promise<string | undefined>((resolve) => {
        resolveFirstOpen = resolve;
      });
      const allProbes = Promise.all(
        candidateUrls.map(async (url) => {
          let requestHeaders: Record<string, string> | undefined;
          if (url.startsWith("https://") && this.options.resolvePairingRequestHeaders) {
            const resolved = await this.options
              .resolvePairingRequestHeaders(url)
              .catch(() => undefined);
            if (resolved && !resolved.ok) {
              return {
                url,
                result: {
                  kind: "auth-required" as const,
                  ...(resolved.reason ? { reason: resolved.reason } : {}),
                },
              };
            }
            requestHeaders = resolved?.headers;
          }
          const result = await probePairingHello({
            baseUrl: url,
            fetchImpl: this.fetchImpl,
            timeoutMs: CLAIM_HELLO_PER_REQUEST_MS,
            signal: totalController.signal,
            ...(requestHeaders ? { headers: requestHeaders } : {}),
          });
          if (result.kind === "open" && !winningUrl) {
            winningUrl = url;
            winningHeaders = requestHeaders;
            resolveFirstOpen?.(url);
          }
          return { url, result };
        }),
      );
      const raceWinner = await Promise.race([
        firstOpenPromise,
        allProbes.then(() => undefined),
      ]);
      if (raceWinner) {
        winningUrl = raceWinner;
        totalController.abort(new Error("winner-selected"));
      }
      probeResults = await allProbes;
    } finally {
      clearTimeout(totalTimer);
    }

    if (!winningUrl) {
      const versionHit = probeResults.find((entry) => entry.result.kind === "version");
      if (versionHit) {
        return {
          ok: false,
          errorCode: "version",
          hostDisplay: hostLabel || displayHostFromUrl(versionHit.url),
          triedUrls: candidateUrls,
        };
      }
      const closedHit = probeResults.find((entry) => entry.result.kind === "not-open");
      if (closedHit) {
        return {
          ok: false,
          errorCode: "not-open",
          hostDisplay: hostLabel || displayHostFromUrl(closedHit.url),
          triedUrls: candidateUrls,
        };
      }
      const authHit = probeResults.find(
        (entry): entry is { url: string; result: { kind: "auth-required"; reason?: string } } =>
          entry.result.kind === "auth-required",
      );
      if (authHit) {
        return {
          ok: false,
          errorCode: "auth-required",
          hostDisplay: hostLabel || displayHostFromUrl(authHit.url),
          triedUrls: candidateUrls,
          ...(authHit.result.reason ? { reason: authHit.result.reason } : {}),
        };
      }
      const wrongServerHit = probeResults.find((entry) => entry.result.kind === "wrong-server");
      if (wrongServerHit) {
        return {
          ok: false,
          errorCode: "wrong-server",
          hostDisplay: displayHostFromUrl(wrongServerHit.url),
          triedUrls: candidateUrls,
        };
      }
      return {
        ok: false,
        errorCode: "unreachable",
        hostDisplay: hostLabel,
        triedUrls: candidateUrls,
      };
    }

    const foundHostDisplay = displayHostFromUrl(winningUrl);
    if (request.claimId) {
      this.options.onClaimProgress?.({
        claimId: request.claimId,
        stage: "found",
        hostDisplay: foundHostDisplay,
      });
    }

    const handshake = await runFederationPairingHandshake({
      baseUrl: winningUrl,
      code: normalizedCode.normalized,
      fetchImpl: this.fetchImpl,
      ...(winningHeaders ? { headers: winningHeaders } : {}),
    });
    if (!handshake.ok) {
      return {
        ok: false,
        errorCode: handshake.errorCode,
        ...(handshake.attemptsLeft !== undefined
          ? { attemptsLeft: handshake.attemptsLeft }
          : {}),
        hostDisplay: hostLabel || foundHostDisplay,
        triedUrls: candidateUrls,
        ...(handshake.reason ? { reason: handshake.reason } : {}),
      };
    }

    if (request.claimId) {
      this.options.onClaimProgress?.({
        claimId: request.claimId,
        stage: "code-accepted",
        hostDisplay: foundHostDisplay,
      });
      this.options.onClaimProgress?.({
        claimId: request.claimId,
        stage: "connecting",
        hostDisplay: foundHostDisplay,
      });
    }

    let imported: {
      accepted: boolean;
      gatewayInstanceId: FederationInstanceId;
      gatewayUrl: string;
      gatewayEndpoints: string[];
    };
    try {
      imported = await this.options.importInvite(handshake.encodedInvite);
    } catch (error) {
      return {
        ok: false,
        errorCode: "enroll-failed",
        hostDisplay: hostLabel || foundHostDisplay,
        reason: redactFederationDiagnostic(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }

    const connectWaitMs = this.options.connectWaitMs ?? CLAIM_CONNECT_WAIT_MS;
    const connectPollMs = this.options.connectPollMs ?? CLAIM_CONNECT_POLL_MS;
    const deadline = this.now() + connectWaitMs;
    let lastHealth: FederationHealthStatus | undefined;
    let connectedEndpoint: FederationEndpointStatus | undefined;

    while (true) {
      try {
        lastHealth = await this.options.readHealth();
        connectedEndpoint = lastHealth.gatewayEndpoints?.find(
          (entry) => entry.state === "active",
        );
        if (connectedEndpoint) break;
      } catch {
        // Keep waiting until deadline.
      }
      if (this.now() >= deadline) break;
      await sleep(Math.min(connectPollMs, Math.max(10, deadline - this.now())));
    }

    const peer = lastHealth?.peers.find(
      (entry) => entry.id === imported.gatewayInstanceId,
    );
    const gatewayLabel =
      peer?.label?.trim() || hostLabel || imported.gatewayInstanceId;
    const permissionRole =
      lastHealth?.memberContainment?.gatewayAssignedRole
      ?? lastHealth?.memberContainment?.effectiveRole
      ?? peer?.permissionRole;

    if (connectedEndpoint) {
      return {
        ok: true,
        result: "connected",
        gatewayInstanceId: imported.gatewayInstanceId,
        gatewayLabel,
        ...(permissionRole ? { permissionRole } : {}),
        endpoint: connectedEndpoint.url,
        endpointStatuses: lastHealth?.gatewayEndpoints,
        helloReachedHost: true,
      };
    }

    return {
      ok: true,
      result: "enrolled-not-connected",
      gatewayInstanceId: imported.gatewayInstanceId,
      gatewayLabel,
      ...(permissionRole ? { permissionRole } : {}),
      endpointStatuses: lastHealth?.gatewayEndpoints,
      helloReachedHost: true,
    };
  }

  /**
   * Probes up to 4 configured local gateway routes using an armed
   * `X-PwrAgent-Security-Probe` challenge. Single-flight with 60 s in-memory
   * cache. Never probes Funnel. Zero SQLite writes.
   */
  async checkRoutes(options?: {
    force?: boolean;
  }): Promise<CheckFederationRoutesResponse> {
    if (!options?.force && this.inFlightRouteCheck) {
      return await this.inFlightRouteCheck;
    }
    const pending = this.checkRoutesUncached(options).finally(() => {
      if (this.inFlightRouteCheck === pending) {
        this.inFlightRouteCheck = undefined;
      }
    });
    this.inFlightRouteCheck = pending;
    return await pending;
  }

  private async checkRoutesUncached(options?: {
    force?: boolean;
  }): Promise<CheckFederationRoutesResponse> {
    const checkSeq = ++this.routeCheckSeq;
    const startGeneration = this.probeGeneration;
    const config = this.options.readListenConfig();
    const isGateway = config.mode === "gateway" || config.mode === "dual";
    if (!isGateway) {
      return { checkedAt: new Date(this.now()).toISOString(), results: [] };
    }

    const [health, tailscaleRead] = await Promise.all([
      this.options.readHealth().catch(() => undefined),
      this.options.readTailscaleStatus().catch(() => undefined),
    ]);

    const ts = tailscaleRead?.status;
    const preview = tailscaleRead?.advertisedEndpointsPreview;
    const listenHostLower = config.listenHost.trim().toLowerCase();
    const listenPort =
      (() => {
        const m = /:(\d+)$/.exec(health?.listenUrl ?? "");
        return m ? Number(m[1]) : config.listenPort;
      })();
    const isWildcard = WILDCARD_HOSTS.has(listenHostLower);
    const isLoopback = LOOPBACK_HOSTS.has(listenHostLower);

    const targets: Array<{ kind: FederationRouteProbeKind; url: string }> = [];
    const lanIp = firstLanIpv4FromPreview(preview, ts?.tailnetIPv4);
    if (isWildcard) {
      if (ts?.connected && ts.dnsName) {
        targets.push({
          kind: "direct-dns",
          url: `http://${ts.dnsName}:${listenPort}/`,
        });
      }
      if (ts?.tailnetIPv4 && (ts.connected || ts.addressSource === "interface")) {
        targets.push({
          kind: "direct-ipv4",
          url: `http://${ts.tailnetIPv4}:${listenPort}/`,
        });
      }
      if (lanIp) {
        targets.push({
          kind: "direct-lan",
          url: `http://${lanIp}:${listenPort}/`,
        });
      }
    } else if (!isLoopback && listenHostLower.length > 0) {
      const normalizedBindHost =
        listenHostLower.startsWith("[") && listenHostLower.endsWith("]")
          ? listenHostLower.slice(1, -1)
          : listenHostLower;
      if (
        ts?.tailnetIPv4
        && (ts.connected || ts.addressSource === "interface")
        && normalizedBindHost === ts.tailnetIPv4.toLowerCase()
      ) {
        if (ts.connected && ts.dnsName) {
          targets.push({
            kind: "direct-dns",
            url: `http://${ts.dnsName}:${listenPort}/`,
          });
        }
        targets.push({
          kind: "direct-ipv4",
          url: `http://${ts.tailnetIPv4}:${listenPort}/`,
        });
      } else if (
        ts?.connected
        && ts.dnsName
        && normalizedBindHost === ts.dnsName.toLowerCase()
      ) {
        targets.push({
          kind: "direct-dns",
          url: `http://${ts.dnsName}:${listenPort}/`,
        });
      } else if (lanIp && normalizedBindHost === lanIp.toLowerCase()) {
        targets.push({
          kind: "direct-lan",
          url: `http://${lanIp}:${listenPort}/`,
        });
      } else {
        const formattedHost =
          normalizedBindHost.includes(":")
            ? `[${normalizedBindHost}]`
            : normalizedBindHost;
        targets.push({
          kind: "direct-lan",
          url: `http://${formattedHost}:${listenPort}/`,
        });
      }
    }
    if (
      ts?.connected
      && ts.dnsName
      && (ts.serve.state === "on" || ts.serve.state === "stale-port")
    ) {
      targets.push({
        kind: "serve",
        url: `https://${ts.dnsName}/pwragent-federation`,
      });
    }

    const checkedAt = new Date(this.now()).toISOString();
    if (targets.length === 0) {
      return { checkedAt, results: [] };
    }

    const cacheKey = `${health?.listenUrl ?? ""}|${startGeneration}|${targets
      .map((t) => `${t.kind}:${t.url}`)
      .join(",")}`;
    const cacheCheckNow = this.now();
    if (
      !options?.force
      && this.routeCheckCache
      && this.routeCheckCache.key === cacheKey
      && this.routeCheckCache.cachedAt <= cacheCheckNow
      && this.routeCheckCache.expiresAt > cacheCheckNow
    ) {
      return this.routeCheckCache.response;
    }

    const securityProbes = this.options.getGatewaySecurityProbes();
    if (!securityProbes) {
      const results: FederationRouteProbeResult[] = targets.map((target) => ({
        kind: target.kind,
        url: target.url,
        status: "not-answering",
        reason: "refused",
        checkedAt,
      }));
      return { checkedAt, results };
    }

    const probe = securityProbes.arm();
    try {
      const localResultsPromise = Promise.all(
        targets.map(async (target): Promise<FederationRouteProbeResult> => {
          const controller = new AbortController();
          const timer = setTimeout(
            () => controller.abort(new Error("timeout")),
            ROUTE_CHECK_TIMEOUT_MS,
          );
          try {
            const response = await this.fetchImpl(target.url, {
              method: "GET",
              headers: {
                "X-PwrAgent-Security-Probe": probe.id,
              },
              signal: controller.signal,
            });
            const proof = response.headers.get("X-PwrAgent-Probe-Proof")?.trim();
            if (response.status === 204 && proof === probe.proof) {
              return {
                kind: target.kind,
                url: target.url,
                status: "verified",
                checkedAt,
              };
            }
            return {
              kind: target.kind,
              url: target.url,
              status: "wrong-server",
              checkedAt,
            };
          } catch (error) {
            return {
              kind: target.kind,
              url: target.url,
              status: "not-answering",
              reason: classifyRouteProbeFailure(error),
              checkedAt,
            };
          } finally {
            clearTimeout(timer);
          }
        }),
      );

      const remoteProbePromise = this.options.requestPeerRouteProbe
        ? this.options
            .requestPeerRouteProbe({ probeId: probe.id, targets })
            .catch(() => undefined)
        : Promise.resolve(undefined);

      const [localResults, remoteResponse] = await Promise.all([
        localResultsPromise,
        remoteProbePromise,
      ]);

      const remoteByUrl = new Map<string, PeerRouteProbeTargetResult>();
      if (remoteResponse) {
        for (const item of remoteResponse.results) {
          remoteByUrl.set(item.url, item);
        }
      }

      const results: FederationRouteProbeResult[] = localResults.map((local) => {
        if (!remoteResponse) return local;
        const remote = remoteByUrl.get(local.url);
        if (!remote) return local;
        let confirmation: FederationRouteRemoteConfirmation;
        if (remote.status === 204 && remote.proof === probe.proof) {
          confirmation = {
            status: "verified",
            peerId: remoteResponse.peerId,
            peerLabel: remoteResponse.peerLabel,
            checkedAt,
          };
        } else if (typeof remote.status === "number") {
          confirmation = {
            status: "wrong-server",
            peerId: remoteResponse.peerId,
            peerLabel: remoteResponse.peerLabel,
            checkedAt,
          };
        } else {
          confirmation = {
            status: "not-answering",
            peerId: remoteResponse.peerId,
            peerLabel: remoteResponse.peerLabel,
            checkedAt,
            ...(remote.reason ? { reason: remote.reason } : {}),
          };
        }
        return {
          ...local,
          remoteConfirmation: confirmation,
        };
      });

      const response: CheckFederationRoutesResponse = { checkedAt, results };
      if (
        this.routeCheckSeq === checkSeq
        && this.probeGeneration === startGeneration
      ) {
        const cachedAt = this.now();
        this.routeCheckCache = {
          key: cacheKey,
          cachedAt,
          expiresAt: cachedAt + ROUTE_CHECK_CACHE_TTL_MS,
          response,
        };
      }
      return response;
    } finally {
      probe.close();
    }
  }
}
