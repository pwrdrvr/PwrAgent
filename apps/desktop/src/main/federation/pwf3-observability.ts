import { Pwf3LiveSessions, type Pwf3ActiveSessionInfo } from "./pwf3-live-sessions";
import {
  PWF3_VERSION,
  Pwf3FrameType,
  Pwf3Lane,
  WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type { FederationSessionAuditKind } from "@pwragent/shared/contracts/federation-storage";
import type {
  ConfigureFederationObservabilityResult,
  ConfigureFederationObservabilityToolArgs,
  FederationOtlpConfigSource,
  FederationTelemetryPeerCompression,
  FederationTelemetryPeerSummary,
  GetFederationTelemetryResult,
} from "@pwragent/shared/contracts/federation-tools";
import type { FrameMeta, FrameObserver, Session } from "@pwragent/federation/pwf3-transport/session";
import { getMainLogger } from "../log";
import {
  recordFederationTraffic,
  summarizeFederationTrafficHistory,
} from "./federation-traffic-capture";
import { snapshotPwf3Telemetry } from "./pwf3-telemetry";
import {
  createPwf3OtlpExporterFromEnv,
  FEDERATION_BYTE_ACCOUNTING,
  PWF3_OTLP_ALLOW_REMOTE_ENV,
  PWF3_OTLP_ENDPOINT_ENV,
  PWF3_OTLP_INTERVAL_MS_ENV,
  Pwf3OtlpExporter,
  resolvePwf3OtlpConfig,
  type OtlpFetch,
} from "./pwf3-otlp-exporter";

const MAX_TRACKED_PEERS = 128;
const MAX_REFUSAL_REASONS = 64;
const MAX_TELEMETRY_PEERS_RESULT = 64;

const log = getMainLogger("pwragent:federation-runtime");

const LANE_NAMES = new Map<number, string>([
  [Pwf3Lane.Control, "control"],
  [Pwf3Lane.InteractiveRpc, "rpc"],
  [Pwf3Lane.EventStream, "events"],
  [Pwf3Lane.RealtimeIo, "realtime"],
  [Pwf3Lane.BulkBlob, "bulk"],
]);

const FRAME_TYPE_NAMES = new Map<string, string>();
for (const [laneKey, types] of Object.entries(Pwf3FrameType) as Array<
  [keyof typeof Pwf3Lane, Record<string, number>]
>) {
  const laneNum = Pwf3Lane[laneKey];
  for (const [typeName, typeNum] of Object.entries(types)) {
    FRAME_TYPE_NAMES.set(`${laneNum}:${typeNum}`, typeName);
  }
}

const WIRE_ERROR_NAMES = new Map<number, string>(
  Object.entries(WireErrorCode).map(([name, code]) => [code, name]),
);

export function pwf3LaneName(lane: number): string {
  return LANE_NAMES.get(lane) ?? "other";
}

export function pwf3FrameTypeName(lane: number, frameType: number): string {
  return FRAME_TYPE_NAMES.get(`${lane}:${frameType}`) ?? "unknown";
}

export function pwf3WireErrorName(code?: number): string | undefined {
  if (code === undefined) return undefined;
  return WIRE_ERROR_NAMES.get(code) ?? "unknown";
}

function sanitizeIdentifier(value: string | undefined, maxLen = 128): string {
  if (!value) return "unknown";
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : "unknown";
}

const NOOP_FRAME_OBSERVER: FrameObserver = {
  selected: () => {},
  sent: () => {},
  received: () => {},
};

type PeerCompressionCounters = {
  wireBytesSent: number;
  uncompressedBytesSent: number;
  wireBytesReceived: number;
  uncompressedBytesReceived: number;
  compressedFramesSent: number;
  compressedFramesReceived: number;
};

export interface Pwf3ObservabilityHooks {
  sessions?: Pwf3LiveSessions;
  onWireTransfer?: (params: {
    peerId: string;
    direction: "sent" | "received";
    byteCount: number;
    at: number;
  }) => void;
  onTrafficRecord?: (
    direction: "sent" | "received",
    fields: Record<string, string | number | boolean | undefined>,
  ) => void;
  appendAudit?: (params: {
    peerId: string;
    sessionId: string;
    kind: FederationSessionAuditKind;
    createdAt: number;
    detail?: string;
  }) => void;
  countLegacyConnections?: () => number;
  isStopping?: () => boolean;
  now?: () => number;
  otlpExporter?: Pwf3OtlpExporter;
  otlpFetch?: OtlpFetch;
  env?: Record<string, string | undefined>;
}

/**
 * Process-local, content-free live observability hub for PWF3 sessions and frames.
 * Bridges PWF3 frame/session telemetry into FederationTransferLedger,
 * FederationTrafficHistory, structured runtime logs, rare session-lifecycle
 * SQLite audit rows, the `get_federation_telemetry` MCP tool, and the opt-in
 * OTLP/HTTP JSON exporter.
 */
export class Pwf3ObservabilityHub {
  private readonly sessions: Pwf3LiveSessions;

  private get activeSessions() {
    return this.sessions.active;
  }

  private readonly compressionByPeer = new Map<string, PeerCompressionCounters>();
  private subResetsSent = 0;
  private subResetsReceived = 0;
  private readonly subResetsByReason = new Map<string, number>();
  private refusalsTotal = 0;
  private readonly refusalsByReason = new Map<string, number>();
  private readonly now: () => number;
  private readonly onTrafficRecord: NonNullable<Pwf3ObservabilityHooks["onTrafficRecord"]>;
  private otlp?: Pwf3OtlpExporter;
  private otlpSource: FederationOtlpConfigSource = "disabled";
  private readonly customOtlp: boolean;
  private lastIdentity?: { instanceId?: string; appVersion?: string };

  constructor(private readonly hooks: Pwf3ObservabilityHooks = {}) {
    this.sessions = hooks.sessions ?? new Pwf3LiveSessions();
    this.now = hooks.now ?? (() => Date.now());
    this.onTrafficRecord = hooks.onTrafficRecord ?? recordFederationTraffic;
    this.customOtlp = hooks.otlpExporter !== undefined;
    this.otlp = hooks.otlpExporter;
    if (this.otlp) {
      this.otlpSource = "runtime";
    }
    this.otlp?.setBeforeFlush(() => this.syncConnectionGauges());
  }

  start(identity?: { instanceId?: string; appVersion?: string }): void {
    if (identity) {
      this.lastIdentity = { ...this.lastIdentity, ...identity };
    }
    if (!this.customOtlp && !this.otlp) {
      this.otlp = createPwf3OtlpExporterFromEnv({
        env: this.hooks.env,
        instanceId: this.lastIdentity?.instanceId,
        appVersion: this.lastIdentity?.appVersion,
        now: this.now,
        fetchImpl: this.hooks.otlpFetch,
      });
      if (this.otlp) {
        this.otlpSource = "env";
      }
    } else if (this.otlp && this.lastIdentity) {
      this.otlp.setResourceIdentity(this.lastIdentity);
    }
    this.otlp?.setBeforeFlush(() => this.syncConnectionGauges());
    this.otlp?.start();
    this.syncConnectionGauges();
  }

  stop(): void {
    this.otlp?.setBeforeFlush(undefined);
    this.otlp?.stop();
    if (!this.customOtlp) {
      this.otlp = undefined;
      this.otlpSource = "disabled";
    }
    if (!this.hooks.sessions) this.sessions.clear();
  }

  async configureOtlp(
    args: ConfigureFederationObservabilityToolArgs,
    identity?: { instanceId?: string; appVersion?: string },
  ): Promise<
    | { ok: true; data: ConfigureFederationObservabilityResult }
    | { ok: false; message: string }
  > {
    if (identity) {
      this.lastIdentity = { ...this.lastIdentity, ...identity };
    }
    const envVars = {
      endpoint: PWF3_OTLP_ENDPOINT_ENV,
      intervalMs: PWF3_OTLP_INTERVAL_MS_ENV,
      allowRemote: PWF3_OTLP_ALLOW_REMOTE_ENV,
    };
    const buildResult = (flushed?: boolean): ConfigureFederationObservabilityResult => ({
      ...(this.lastIdentity?.instanceId ? { localInstanceId: this.lastIdentity.instanceId } : {}),
      otlpSource: this.otlp ? this.otlpSource : "disabled",
      otlpExporter: this.otlp
        ? { ...this.otlp.status(), source: this.otlpSource }
        : { enabled: false, source: "disabled" },
      envVars,
      ...(flushed !== undefined ? { flushed } : {}),
    });

    const isReadOnly =
      args.otlpEnabled === undefined
      && args.otlpEndpoint === undefined
      && args.otlpIntervalMs === undefined;
    if (isReadOnly) {
      const flushed = args.flushNow && this.otlp ? await this.otlp.flush() : undefined;
      return { ok: true, data: buildResult(flushed) };
    }

    if (args.otlpEnabled === false) {
      this.otlp?.setBeforeFlush(undefined);
      this.otlp?.stop();
      this.otlp = undefined;
      this.otlpSource = "disabled";
      log.info("federation OTLP runtime exporter disabled");
      return { ok: true, data: buildResult() };
    }

    const envResolved = resolvePwf3OtlpConfig(this.hooks.env);
    const candidateEndpoint =
      args.otlpEndpoint
      ?? this.otlp?.status().endpoint
      ?? (envResolved.enabled ? envResolved.endpoint : undefined);
    if (!candidateEndpoint) {
      return {
        ok: false,
        message:
          "otlpEndpoint is required when enabling OTLP export (for example http://127.0.0.1:18889 for Aspire Dashboard or http://127.0.0.1:4318 for Grafana LGTM).",
      };
    }

    // Runtime MCP configuration is strictly loopback-only: never pass
    // PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE so agents cannot redirect OTLP off-host.
    const candidateInterval =
      args.otlpIntervalMs
      ?? this.otlp?.status().intervalMs
      ?? (envResolved.enabled ? envResolved.intervalMs : undefined);
    const validated = resolvePwf3OtlpConfig({
      [PWF3_OTLP_ENDPOINT_ENV]: candidateEndpoint,
      ...(candidateInterval !== undefined
        ? { [PWF3_OTLP_INTERVAL_MS_ENV]: String(candidateInterval) }
        : {}),
    });
    if (!validated.enabled) {
      return {
        ok: false,
        message:
          `Rejected OTLP endpoint (${validated.invalidReason ?? "invalid"}): runtime OTLP export accepts only loopback http(s) URLs without credentials, query strings, or fragments.`,
      };
    }

    this.otlp?.setBeforeFlush(undefined);
    this.otlp?.stop();
    this.otlp = new Pwf3OtlpExporter({
      endpoint: validated.endpoint,
      intervalMs: validated.intervalMs,
      timeoutMs: validated.timeoutMs,
      instanceId: this.lastIdentity?.instanceId,
      appVersion: this.lastIdentity?.appVersion,
      now: this.now,
      fetchImpl: this.hooks.otlpFetch,
    });
    this.otlpSource = "runtime";
    this.otlp.setBeforeFlush(() => this.syncConnectionGauges());
    this.otlp.start();
    this.syncConnectionGauges();
    this.otlp.recordLogEvent({
      severity: "INFO",
      body: "federation.observability.otlp.enabled",
      attributes: {
        "otlp.source": "runtime",
        "otlp.interval_ms": validated.intervalMs,
      },
    });
    log.info("federation OTLP runtime exporter enabled", {
      endpoint: validated.endpoint,
      intervalMs: validated.intervalMs,
    });
    const flushed = args.flushNow ? await this.otlp.flush() : undefined;
    return { ok: true, data: buildResult(flushed) };
  }

  observeSession(
    session: Session,
    direction: "incoming" | "outgoing",
    options?: { migrated?: boolean; registration?: ReturnType<Pwf3LiveSessions["open"]> },
  ): FrameObserver {
    // Standalone observers own a local registry. In the desktop the runtime
    // registers first, even when no instrumentation can be installed.
    const registration = this.hooks.sessions
      ? options?.registration : this.sessions.open(session, direction, this.now());
    if (!registration) return NOOP_FRAME_OBSERVER;
    const { current: tracked, previous } = registration;
    const { sessionId, connectedAt, features, profiles, zstdEnabled } = tracked;
    const peerId = sanitizeIdentifier(tracked.peerId);
    const replaced = Boolean(previous);
    if (previous?.direction === "incoming") {
      this.hooks.appendAudit?.({
        peerId,
        sessionId: previous.sessionId,
        kind: "disconnected",
        createdAt: connectedAt,
        detail: "pwf3_replaced",
      });
    }

    const eventMessage = direction === "incoming"
      ? "federation pwf3 session accepted"
      : options?.migrated
        ? "federation pwf3 session migrated"
        : "federation pwf3 session connected";

    log.info(eventMessage, {
      peerId,
      protocol: "pwf3",
      direction,
      sessionId,
      features: features.join(","),
      profileCount: Object.keys(profiles).length,
      zstd: zstdEnabled,
      ...(replaced ? { replaced: true } : {}),
    });

    if (direction === "incoming") {
      this.hooks.appendAudit?.({
        peerId,
        sessionId,
        kind: "connected",
        createdAt: connectedAt,
        detail: zstdEnabled ? "pwf3_accept:zstd" : "pwf3_accept",
      });
    }

    this.otlp?.recordLogEvent({
      severity: "INFO",
      body: direction === "incoming"
        ? "federation.pwf3.session.accepted"
        : options?.migrated
          ? "federation.pwf3.session.migrated"
          : "federation.pwf3.session.connected",
      attributes: {
        "peer.id": peerId,
        protocol: "pwf3",
        direction,
        zstd: zstdEnabled,
        features: features.join(","),
        replaced,
      },
    });
    this.syncConnectionGauges();

    session.signal.addEventListener("abort", () => {
      const disconnectedAt = this.now();
      const uptimeMs = Math.max(0, disconnectedAt - connectedAt);
      const closeError = pwf3WireErrorName(session.closeCode);

      log.info("federation pwf3 session disconnected", {
        peerId,
        protocol: "pwf3",
        direction,
        sessionId,
        uptimeMs,
        ...(closeError ? { closeCode: closeError } : {}),
        ...(tracked.replaced ? { replaced: true } : {}),
      });

      if (
        direction === "incoming"
        && !tracked.replaced
        && !tracked.detachedByStop
        && !this.hooks.isStopping?.()
      ) {
        this.hooks.appendAudit?.({
          peerId,
          sessionId,
          kind: "disconnected",
          createdAt: disconnectedAt,
          detail: closeError ? `pwf3_closed:${closeError}` : "pwf3_closed",
        });
      }

      this.otlp?.recordLogEvent({
        severity: "INFO",
        body: "federation.pwf3.session.disconnected",
        attributes: {
          "peer.id": peerId,
          protocol: "pwf3",
          direction,
          "uptime.ms": uptimeMs,
          ...(closeError ? { "error.code": closeError } : {}),
          replaced: tracked.replaced,
        },
      });
      if (!tracked.replaced && !tracked.detachedByStop) this.syncConnectionGauges();
    }, { once: true });

    return {
      selected: () => {},
      sent: (lane, frameType, wireBytes, method, meta) => {
        this.handleFrame(peerId, "sent", lane, frameType, wireBytes, method ?? meta?.method, meta?.error, meta);
      },
      received: (lane, frameType, wireBytes, error, meta) => {
        this.handleFrame(peerId, "received", lane, frameType, wireBytes, meta?.method, error ?? meta?.error, meta);
      },
    };
  }

  recordMigrationNegotiated(params: { peerId: string; sessionId: string }): void {
    const peerId = sanitizeIdentifier(params.peerId);
    log.info("federation pwf3 migration negotiated", {
      peerId,
      protocol: "pwf3",
      sessionId: sanitizeIdentifier(params.sessionId),
    });
    this.otlp?.recordLogEvent({
      severity: "INFO",
      body: "federation.pwf3.migration.negotiated",
      attributes: {
        "peer.id": peerId,
        protocol: "pwf3",
      },
    });
  }

  recordLegacyTransfer(params: {
    peerId: string;
    direction: "sent" | "received";
    wireBytes: number;
    uncompressedBytes?: number;
    frameType: string;
  }): void {
    this.otlp?.recordFrame({
      peerId: params.peerId,
      protocol: "legacy",
      direction: params.direction,
      lane: "legacy",
      frameType: params.frameType,
      wireBytes: params.wireBytes,
      uncompressedBytes: params.uncompressedBytes,
    });
  }

  recordRefusal(event: { peerId?: string; reason?: string; surface?: string }): void {
    const reason = sanitizeIdentifier(event.reason, 64);
    this.refusalsTotal += 1;
    const key = this.refusalsByReason.has(reason) || this.refusalsByReason.size < MAX_REFUSAL_REASONS
      ? reason
      : "other";
    this.refusalsByReason.set(key, (this.refusalsByReason.get(key) ?? 0) + 1);
    this.otlp?.recordRefusal({
      peerId: event.peerId,
      reason: key,
      surface: event.surface,
    });
  }

  syncConnectionGauges(): void {
    if (!this.otlp) return;
    this.otlp.setActiveConnections("pwf3", this.activeSessions.size);
    if (this.hooks.countLegacyConnections) {
      this.otlp.setActiveConnections("legacy", this.hooks.countLegacyConnections());
    }
  }

  getActiveSession(peerId: string): Pwf3ActiveSessionInfo | undefined {
    const tracked = this.activeSessions.get(peerId);
    if (!tracked) return undefined;
    return {
      peerId: tracked.peerId,
      direction: tracked.direction,
      sessionId: tracked.sessionId,
      connectedAt: tracked.connectedAt,
      features: [...tracked.features],
      profiles: { ...tracked.profiles },
      zstdEnabled: tracked.zstdEnabled,
    };
  }

  listActiveSessions(): Pwf3ActiveSessionInfo[] {
    return [...this.activeSessions.values()].map((tracked) => ({
      peerId: tracked.peerId,
      direction: tracked.direction,
      sessionId: tracked.sessionId,
      connectedAt: tracked.connectedAt,
      features: [...tracked.features],
      profiles: { ...tracked.profiles },
      zstdEnabled: tracked.zstdEnabled,
    }));
  }

  snapshotCompression(peerId: string): FederationTelemetryPeerCompression | undefined {
    const entry = this.compressionByPeer.get(peerId);
    if (!entry) return undefined;
    return {
      ...entry,
      savedBytesSent: Math.max(0, entry.uncompressedBytesSent - entry.wireBytesSent),
      savedBytesReceived: Math.max(0, entry.uncompressedBytesReceived - entry.wireBytesReceived),
    };
  }

  snapshotTelemetry(params: {
    health: FederationHealthStatus;
    localAppVersion?: string;
    peerId?: string;
    topTalkersLimit?: number;
    includeCounters?: boolean;
    now?: number;
  }): GetFederationTelemetryResult {
    const capturedAt = params.now ?? this.now();
    const filterPeer = params.peerId?.trim() || undefined;
    const allPeers: FederationTelemetryPeerSummary[] = [];
    const seenPeers = new Set<string>();
    const activeConnectionByPeer = new Map<string, NonNullable<FederationHealthStatus["activeConnections"]>[number]>();
    if (params.health.activeConnections) {
      for (const conn of params.health.activeConnections) {
        if (!activeConnectionByPeer.has(conn.peerId)) {
          activeConnectionByPeer.set(conn.peerId, conn);
        }
      }
    }

    for (const peer of params.health.peers) {
      if (filterPeer && peer.id !== filterPeer) continue;
      seenPeers.add(peer.id);
      const activeConn = activeConnectionByPeer.get(peer.id);
      // A router replacement can precede the old session's abort callback.
      // The health snapshot owns the selected direct protocol.
      const direct = peer.transportProtocol ?? activeConn?.protocol;
      const pwf3 = peer.status === "connected" && direct !== "legacy"
        ? this.activeSessions.get(peer.id) : undefined;
      const compression = this.snapshotCompression(peer.id);
      const protocol: FederationTelemetryPeerSummary["protocol"] = peer.status !== "connected"
        ? "disconnected"
        : direct ?? (pwf3 ? "pwf3" : activeConn ? "legacy" : "relayed");
      allPeers.push({
        peerId: peer.id,
        label: peer.label,
        status: peer.status,
        protocol,
        protocolVersion: pwf3 ? PWF3_VERSION : peer.protocolVersion,
        ...(protocol !== "disconnected" && (pwf3?.direction || activeConn?.direction)
          ? { direction: pwf3?.direction ?? activeConn?.direction }
          : {}),
        ...(peer.host?.appVersion ? { appVersion: peer.host.appVersion } : {}),
        ...(pwf3
          ? {
              connectedAt: pwf3.connectedAt,
              uptimeMs: Math.max(0, capturedAt - pwf3.connectedAt),
              zstdEnabled: pwf3.zstdEnabled,
              pwf3Features: [...pwf3.features],
              pwf3Profiles: { ...pwf3.profiles },
            }
          : (protocol === "pwf3" || protocol === "legacy") && peer.lastConnectedAt !== undefined
            ? { connectedAt: peer.lastConnectedAt }
            : {}),
        ...(peer.transfer ? { transfer: { ...peer.transfer } } : {}),
        ...(compression ? { compression } : {}),
      });
    }

    for (const [peerId, pwf3] of this.activeSessions) {
      if (seenPeers.has(peerId)) continue;
      if (filterPeer && peerId !== filterPeer) continue;
      const compression = this.snapshotCompression(peerId);
      allPeers.push({
        peerId,
        status: "connected",
        protocol: "pwf3",
        protocolVersion: PWF3_VERSION,
        direction: pwf3.direction,
        connectedAt: pwf3.connectedAt,
        uptimeMs: Math.max(0, capturedAt - pwf3.connectedAt),
        zstdEnabled: pwf3.zstdEnabled,
        pwf3Features: [...pwf3.features],
        pwf3Profiles: { ...pwf3.profiles },
        ...(compression ? { compression } : {}),
      });
    }

    const peersTruncated = allPeers.length > MAX_TELEMETRY_PEERS_RESULT;
    const recentTraffic60s = summarizeFederationTrafficHistory(
      { peerId: filterPeer, limit: params.topTalkersLimit },
      capturedAt,
    );

    return {
      capturedAt,
      byteAccounting: FEDERATION_BYTE_ACCOUNTING,
      federationEnabled: params.health.enabled,
      ...(params.health.instanceId ? { localInstanceId: params.health.instanceId } : {}),
      ...(params.localAppVersion ? { localAppVersion: params.localAppVersion } : {}),
      otlpExporter: this.otlp
        ? { ...this.otlp.status(), source: this.otlpSource }
        : { enabled: false, source: "disabled" },
      peers: allPeers.slice(0, MAX_TELEMETRY_PEERS_RESULT),
      peersTruncated,
      ...(params.includeCounters !== false ? { pwf3Counters: snapshotPwf3Telemetry() } : {}),
      resetsAndRefusals: {
        subResetsSent: this.subResetsSent,
        subResetsReceived: this.subResetsReceived,
        subResetsByReason: Object.fromEntries(this.subResetsByReason),
        refusalsTotal: this.refusalsTotal,
        refusalsByReason: Object.fromEntries(this.refusalsByReason),
      },
      recentTraffic60s,
    };
  }

  private handleFrame(
    peerId: string,
    direction: "sent" | "received",
    lane: number,
    frameType: number,
    wireBytes: number,
    method: string | undefined,
    errorCode: number | undefined,
    meta: FrameMeta | undefined,
  ): void {
    // Skip control keepalives/handshake/window-update; keep PEER_DIR_DELTA.
    if (lane === Pwf3Lane.Control && frameType !== Pwf3FrameType.Control.PEER_DIR_DELTA) {
      return;
    }
    if (!Number.isFinite(wireBytes) || wireBytes < 0) return;
    const safeWireBytes = Math.trunc(wireBytes);
    const uncompressedBytes =
      meta?.uncompressedBytes !== undefined
      && Number.isFinite(meta.uncompressedBytes)
      && meta.uncompressedBytes >= 0
        ? Math.trunc(meta.uncompressedBytes)
        : safeWireBytes;
    const compressed = meta?.compressed === true;
    const at = this.now();

    this.hooks.onWireTransfer?.({
      peerId,
      direction,
      byteCount: safeWireBytes,
      at,
    });

    const laneName = pwf3LaneName(lane);
    const frameTypeName = pwf3FrameTypeName(lane, frameType);
    const errorName = pwf3WireErrorName(errorCode);

    this.onTrafficRecord(direction, {
      protocol: "pwf3",
      peerId,
      lane: laneName,
      frameType: frameTypeName,
      ...(method ? { method } : {}),
      wireBytes: safeWireBytes,
      uncompressedBytes,
      compressed,
      ...(errorName ? { error: errorName } : {}),
      ...(meta?.latencyMs !== undefined && Number.isFinite(meta.latencyMs)
        ? { latencyMs: Math.max(0, Math.round(meta.latencyMs)) }
        : {}),
    });

    this.recordCompression(peerId, direction, safeWireBytes, uncompressedBytes, compressed);

    if (lane === Pwf3Lane.EventStream && frameType === Pwf3FrameType.EventStream.SUB_RESET) {
      if (direction === "sent") this.subResetsSent += 1;
      else this.subResetsReceived += 1;
      const reason = errorName ?? "unknown";
      this.subResetsByReason.set(reason, (this.subResetsByReason.get(reason) ?? 0) + 1);
      this.otlp?.recordLogEvent({
        severity: "WARN",
        body: "federation.pwf3.sub_reset",
        attributes: {
          "peer.id": peerId,
          direction,
          "error.code": reason,
        },
      });
    }

    this.otlp?.recordFrame({
      peerId,
      protocol: "pwf3",
      direction,
      lane: laneName,
      frameType: frameTypeName,
      wireBytes: safeWireBytes,
      uncompressedBytes,
      compressed,
      method,
      error: errorName,
      latencyMs: meta?.latencyMs,
    });
  }

  private recordCompression(
    peerId: string,
    direction: "sent" | "received",
    wireBytes: number,
    uncompressedBytes: number,
    compressed: boolean,
  ): void {
    const key = this.compressionByPeer.has(peerId) || this.compressionByPeer.size < MAX_TRACKED_PEERS
      ? peerId
      : "other";
    let entry = this.compressionByPeer.get(key);
    if (!entry) {
      entry = {
        wireBytesSent: 0,
        uncompressedBytesSent: 0,
        wireBytesReceived: 0,
        uncompressedBytesReceived: 0,
        compressedFramesSent: 0,
        compressedFramesReceived: 0,
      };
      this.compressionByPeer.set(key, entry);
    }
    if (direction === "sent") {
      entry.wireBytesSent += wireBytes;
      entry.uncompressedBytesSent += uncompressedBytes;
      if (compressed) entry.compressedFramesSent += 1;
    } else {
      entry.wireBytesReceived += wireBytes;
      entry.uncompressedBytesReceived += uncompressedBytes;
      if (compressed) entry.compressedFramesReceived += 1;
    }
  }
}
