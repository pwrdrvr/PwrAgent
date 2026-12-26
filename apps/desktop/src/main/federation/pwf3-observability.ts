import { Pwf3LiveSessions, type Pwf3ActiveSessionInfo } from "./pwf3-live-sessions";
import {
  PWF3_VERSION,
  Pwf3FrameType,
  Pwf3Lane,
  WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import {
  sanitizeFederationAppVersion,
  sanitizeFederationBuildInfo,
  type FederationBuildInfo,
  type FederationHealthStatus,
} from "@pwragent/shared/contracts/federation";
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
import { clampOtlpExportIntervalMs, normalizeOtlpEndpoint } from "@pwragent/shared/otlp-export";
import {
  sanitizeOptionalAttrValue,
  sanitizeOptionalProfileSegment,
} from "./otlp-sdk-transport";
import {
  FEDERATION_BYTE_ACCOUNTING,
  federationPeerAlias,
  knownFederationPeerAlias,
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

function sanitizeVersion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Content-free peer build attributes for OTLP connection lifecycle events.
 * Deliberately omits branch names and paths for privacy.
 */
function otlpPeerBuildAttributes(remote?: {
  appVersion?: string;
  build?: FederationBuildInfo;
}): Record<string, string | boolean | undefined> {
  const version = sanitizeVersion(remote?.appVersion);
  const build = sanitizeFederationBuildInfo(remote?.build);
  return {
    ...(version ? { "peer.version": version } : {}),
    ...(build ? { "peer.build.kind": build.kind } : {}),
    ...(build?.kind === "development" && build.commitSha
      ? { "peer.build.commit": build.commitSha }
      : {}),
    ...(build?.kind === "development" && build.detachedHead
      ? { "peer.build.detached_head": true }
      : {}),
  };
}

function peerIdentitySignature(remote?: {
  appVersion?: string;
  build?: FederationBuildInfo;
}): string {
  const version = sanitizeVersion(remote?.appVersion) ?? "";
  const build = sanitizeFederationBuildInfo(remote?.build);
  if (!version && !build) return "";
  return [
    version,
    build?.kind ?? "",
    build?.kind === "development" ? build.commitSha ?? "" : "",
    build?.kind === "development" && build.detachedHead ? "1" : "",
  ].join("|");
}

/** Only the path kind and its quality. Addresses never reach telemetry. */
function carrierSummary(link: { carrier: Session["carrier"]; path: Session["carrierPath"] }):
Pick<FederationTelemetryPeerSummary, "pwf3Carrier" | "pwf3Path"> {
  const { carrier, path } = link;
  return {
    pwf3Carrier: carrier,
    ...(path && { pwf3Path: { kind: path.kind, ...(path.vpn && { vpn: true }), rttMs: path.rttMs, changes: path.changes } }),
  };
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
    dataByteCount: number;
    lane: number;
    frameType: number;
    routed?: boolean;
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
  readPeerIdentity?: (peerId: string) => { appVersion?: string; build?: FederationBuildInfo } | undefined;
  isStopping?: () => boolean;
  now?: () => number;
  otlpExporter?: Pwf3OtlpExporter;
  otlpFetch?: OtlpFetch;
  env?: Record<string, string | undefined>;
  /** The profile's saved Telemetry export setting (`[observability]` in config.toml). */
  readOtlpSettings?: () => Pwf3OtlpSettings | undefined;
}

export type Pwf3OtlpSettings = {
  enabled?: boolean;
  endpoint?: string;
  intervalMs?: number;
};

function otlpSettingsKey(settings: Pwf3OtlpSettings | undefined): string {
  return JSON.stringify([settings?.enabled ?? false, settings?.endpoint ?? "", settings?.intervalMs ?? null]);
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
  private readonly lastLoggedPeerIdentity = new Map<string, string>();
  private subResetsSent = 0;
  private subResetsReceived = 0;
  private readonly subResetsByReason = new Map<string, number>();
  private refusalsTotal = 0;
  private readonly refusalsByReason = new Map<string, number>();
  private readonly now: () => number;
  private readonly onTrafficRecord: NonNullable<Pwf3ObservabilityHooks["onTrafficRecord"]>;
  private otlp?: Pwf3OtlpExporter;
  private otlpSource: FederationOtlpConfigSource = "disabled";
  /** Endpoint and interval of the live exporter, or "custom" for an injected one. */
  private otlpKey?: string;
  private readonly customOtlp?: Pwf3OtlpExporter;
  /**
   * An agent's choice through `configure_federation_observability`. It lasts
   * until the process exits, survives Federation restarts, and gives way when
   * the operator changes the saved setting.
   */
  private sessionChoice?: { enabled: false } | { enabled: true; endpoint: string; intervalMs: number };
  private settingsKey?: string;
  private readonly warnedInvalid = new Set<string>();
  /** Between stop() and the next start(): keep the choice, run no timers. */
  private suspended = false;
  private lastIdentity?: {
    instanceId?: string;
    appVersion?: string;
    build?: FederationBuildInfo;
    hostName?: string;
    profileName?: string;
  };

  constructor(private readonly hooks: Pwf3ObservabilityHooks = {}) {
    this.sessions = hooks.sessions ?? new Pwf3LiveSessions();
    this.now = hooks.now ?? (() => Date.now());
    this.onTrafficRecord = hooks.onTrafficRecord ?? recordFederationTraffic;
    this.customOtlp = hooks.otlpExporter;
    if (this.customOtlp) {
      this.otlp = this.customOtlp;
      this.otlpKey = "custom";
      this.otlpSource = "runtime";
      this.otlp.setBeforeFlush(() => this.syncConnectionGauges());
    }
  }

  private mergeIdentity(identity?: {
    instanceId?: string;
    appVersion?: string;
    build?: FederationBuildInfo;
    hostName?: string;
    profileName?: string;
  }): void {
    if (!identity) return;
    const instanceId = identity.instanceId?.trim() || undefined;
    const appVersion = sanitizeOptionalAttrValue(identity.appVersion);
    const build = sanitizeFederationBuildInfo(identity.build);
    const hostName = sanitizeOptionalAttrValue(identity.hostName);
    const profileName = sanitizeOptionalProfileSegment(identity.profileName);
    this.lastIdentity = {
      ...this.lastIdentity,
      ...(instanceId !== undefined ? { instanceId } : {}),
      ...(appVersion !== undefined ? { appVersion } : {}),
      ...(build !== undefined ? { build } : {}),
      ...(hostName !== undefined ? { hostName } : {}),
      ...(profileName !== undefined ? { profileName } : {}),
    };
  }

  start(identity?: {
    instanceId?: string;
    appVersion?: string;
    build?: FederationBuildInfo;
    hostName?: string;
    profileName?: string;
  }): void {
    this.mergeIdentity(identity);
    this.suspended = false;
    this.settingsKey = otlpSettingsKey(this.readOtlpSettings());
    this.reconcileOtlp();
  }

  stop(): void {
    // Federation restarts call stop() then start(). The exporter and the
    // choice behind it outlive the restart; only its timers stop.
    this.suspended = true;
    this.otlp?.setBeforeFlush(undefined);
    this.otlp?.stop();
    if (!this.hooks.sessions) this.sessions.clear();
  }

  /**
   * Re-read the saved Telemetry export setting. A changed setting is the
   * operator's latest choice, so it replaces an agent's session choice.
   * Writes to other settings leave everything as it is.
   */
  refreshOtlpSettings(): void {
    const settings = this.readOtlpSettings();
    const key = otlpSettingsKey(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.sessionChoice = undefined;
    if (this.reconcileOtlp() && this.otlpSource === "settings") {
      this.recordOtlpEnabled("settings");
    }
  }

  /** The operator changed Telemetry export in Settings: drop an agent's session choice. */
  clearOtlpSessionChoice(): void {
    if (!this.sessionChoice) return;
    this.sessionChoice = undefined;
    if (this.reconcileOtlp() && this.otlpSource !== "disabled") {
      this.recordOtlpEnabled(this.otlpSource);
    }
  }

  private readOtlpSettings(): Pwf3OtlpSettings | undefined {
    try {
      return this.hooks.readOtlpSettings?.();
    } catch {
      return undefined;
    }
  }

  private warnInvalidOnce(source: string, reason: string): void {
    const key = `${source}:${reason}`;
    if (this.warnedInvalid.has(key)) return;
    this.warnedInvalid.add(key);
    log.warn("ignoring invalid OTLP export configuration", { source, reason });
  }

  /** Precedence: agent session, then launch environment, then the saved setting. */
  private desiredOtlp():
    | { source: Exclude<FederationOtlpConfigSource, "disabled">; endpoint: string; intervalMs: number }
    | { source: "runtime"; custom: Pwf3OtlpExporter }
    | undefined {
    if (this.sessionChoice) {
      return this.sessionChoice.enabled
        ? { source: "runtime", endpoint: this.sessionChoice.endpoint, intervalMs: this.sessionChoice.intervalMs }
        : undefined;
    }
    if (this.customOtlp) return { source: "runtime", custom: this.customOtlp };
    const env = this.hooks.env ?? process.env;
    if (env[PWF3_OTLP_ENDPOINT_ENV]?.trim()) {
      const resolved = resolvePwf3OtlpConfig(env);
      if (!resolved.enabled) {
        this.warnInvalidOnce("env", resolved.invalidReason ?? "invalid");
        return undefined;
      }
      return { source: "env", endpoint: resolved.endpoint, intervalMs: resolved.intervalMs };
    }
    const settings = this.readOtlpSettings();
    if (!settings?.enabled || !settings.endpoint) return undefined;
    // Settings, like the agent tool, never reach a remote collector.
    const normalized = normalizeOtlpEndpoint(settings.endpoint);
    if (!normalized.ok) {
      this.warnInvalidOnce("settings", normalized.reason);
      return undefined;
    }
    return {
      source: "settings",
      endpoint: normalized.endpoint,
      intervalMs: clampOtlpExportIntervalMs(settings.intervalMs),
    };
  }

  /**
   * Make the live exporter match the desired choice. The same endpoint and
   * interval keep the same exporter, so cumulative metrics continue. Returns
   * true when it replaced the exporter.
   */
  private reconcileOtlp(): boolean {
    const desired = this.desiredOtlp();
    const key = !desired
      ? undefined
      : "custom" in desired
        ? "custom"
        : `${desired.endpoint}|${desired.intervalMs}`;
    let replaced = false;
    if (key !== this.otlpKey) {
      this.otlp?.setBeforeFlush(undefined);
      if (this.otlp === this.customOtlp) this.otlp?.stop();
      else this.otlp?.dispose();
      this.otlp = !desired
        ? undefined
        : "custom" in desired
          ? desired.custom
          : new Pwf3OtlpExporter({
            endpoint: desired.endpoint,
            intervalMs: desired.intervalMs,
            instanceId: this.lastIdentity?.instanceId,
            appVersion: this.lastIdentity?.appVersion,
            build: this.lastIdentity?.build,
            hostName: this.lastIdentity?.hostName,
            profileName: this.lastIdentity?.profileName,
            now: this.now,
            fetchImpl: this.hooks.otlpFetch,
          });
      this.otlpKey = key;
      replaced = true;
      // A newly created or replaced exporter has never seen prior peer identity
      // events; clear deduplication state so active peers are reported to it.
      this.lastLoggedPeerIdentity.clear();
      if (!desired) log.info("federation OTLP exporter disabled");
    } else if (this.otlp && this.lastIdentity) {
      this.otlp.setResourceIdentity(this.lastIdentity);
    }
    this.otlpSource = desired?.source ?? "disabled";
    if (this.otlp && !this.suspended) {
      this.otlp.setBeforeFlush(() => this.syncConnectionGauges());
      this.otlp.start();
    }
    return replaced;
  }

  private recordOtlpEnabled(source: FederationOtlpConfigSource): void {
    const status = this.otlp?.status();
    if (!status) return;
    this.otlp?.recordLogEvent({
      severity: "INFO",
      body: "federation.observability.otlp.enabled",
      attributes: {
        "otlp.source": source,
        "otlp.interval_ms": status.intervalMs ?? 0,
      },
    });
    log.info("federation OTLP exporter enabled", {
      source,
      endpoint: status.endpoint,
      intervalMs: status.intervalMs,
    });
  }

  async configureOtlp(
    args: ConfigureFederationObservabilityToolArgs,
    identity?: {
      instanceId?: string;
      appVersion?: string;
      build?: FederationBuildInfo;
      hostName?: string;
      profileName?: string;
    },
  ): Promise<
    | { ok: true; data: ConfigureFederationObservabilityResult }
    | { ok: false; message: string }
  > {
    this.mergeIdentity(identity);
    if (this.otlp && this.lastIdentity) {
      this.otlp.setResourceIdentity(this.lastIdentity);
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
    // An explicit flush request skips any collector backoff.
    const flush = async () => args.flushNow && this.otlp
      ? await this.otlp.flush({ force: true })
      : undefined;

    const isReadOnly =
      args.otlpEnabled === undefined
      && args.otlpEndpoint === undefined
      && args.otlpIntervalMs === undefined;
    if (isReadOnly) {
      return { ok: true, data: buildResult(await flush()) };
    }

    if (args.otlpEnabled === false) {
      this.sessionChoice = { enabled: false };
      this.reconcileOtlp();
      log.info("federation OTLP runtime exporter disabled");
      return { ok: true, data: buildResult() };
    }

    const envResolved = resolvePwf3OtlpConfig(this.hooks.env);
    // With export off, an enable without a URL resumes the operator's saved
    // collector. It is checked as loopback below like any other.
    const saved = this.readOtlpSettings();
    const savedEndpoint = saved?.endpoint?.trim() || undefined;
    const candidateEndpoint =
      args.otlpEndpoint
      ?? this.otlp?.status().endpoint
      ?? (envResolved.enabled ? envResolved.endpoint : undefined)
      ?? savedEndpoint;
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
      ?? (envResolved.enabled ? envResolved.intervalMs : undefined)
      ?? (savedEndpoint ? saved?.intervalMs : undefined);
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

    this.sessionChoice = {
      enabled: true,
      endpoint: validated.endpoint,
      intervalMs: validated.intervalMs,
    };
    this.reconcileOtlp();
    this.recordOtlpEnabled("runtime");
    return { ok: true, data: buildResult(await flush()) };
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

    const remoteIdentity = this.hooks.readPeerIdentity?.(peerId);
    if (this.otlp) {
      const remoteSignature = peerIdentitySignature(remoteIdentity);
      if (remoteSignature) {
        this.rememberLoggedPeerIdentity(peerId, remoteSignature);
      } else {
        this.lastLoggedPeerIdentity.delete(peerId);
      }

      this.otlp.recordLogEvent({
        severity: "INFO",
        body: direction === "incoming"
          ? "federation.pwf3.session.accepted"
          : options?.migrated
            ? "federation.pwf3.session.migrated"
            : "federation.pwf3.session.connected",
        attributes: {
          ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
          protocol: "pwf3",
          direction,
          zstd: zstdEnabled,
          features: features.join(","),
          replaced,
          ...otlpPeerBuildAttributes(remoteIdentity),
        },
      });
    }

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

      if (!tracked.replaced) {
        this.lastLoggedPeerIdentity.delete(peerId);
      }

      this.otlp?.recordLogEvent({
        severity: "INFO",
        body: "federation.pwf3.session.disconnected",
        attributes: {
          ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
          protocol: "pwf3",
          direction,
          "uptime.ms": uptimeMs,
          ...(closeError ? { "error.code": closeError } : {}),
          replaced: tracked.replaced,
        },
      });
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

  recordLegacySessionConnected(params: {
    peerId: string;
    direction: "incoming" | "outgoing";
    replaced?: boolean;
    appVersion?: string;
    build?: FederationBuildInfo;
  }): void {
    if (!this.otlp) return;
    const peerId = sanitizeIdentifier(params.peerId);
    const remoteIdentity = params.appVersion !== undefined || params.build !== undefined
      ? { appVersion: params.appVersion, build: params.build }
      : this.hooks.readPeerIdentity?.(peerId);
    const signature = peerIdentitySignature(remoteIdentity);
    if (signature) {
      this.rememberLoggedPeerIdentity(peerId, signature);
    } else {
      this.lastLoggedPeerIdentity.delete(peerId);
    }
    this.otlp.recordLogEvent({
      severity: "INFO",
      body: params.direction === "incoming"
        ? "federation.legacy.session.accepted"
        : "federation.legacy.session.connected",
      attributes: {
        ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
        protocol: "legacy",
        direction: params.direction,
        replaced: Boolean(params.replaced),
        ...otlpPeerBuildAttributes(remoteIdentity),
      },
    });
  }

  recordLegacySessionDisconnected(params: {
    peerId: string;
    direction: "incoming" | "outgoing";
    replaced?: boolean;
  }): void {
    const peerId = sanitizeIdentifier(params.peerId);
    if (!params.replaced) {
      this.lastLoggedPeerIdentity.delete(peerId);
    }
    this.otlp?.recordLogEvent({
      severity: "INFO",
      body: "federation.legacy.session.disconnected",
      attributes: {
        ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
        protocol: "legacy",
        direction: params.direction,
        replaced: Boolean(params.replaced),
      },
    });
  }

  /**
   * Record a remote peer's build identity when learned or updated via directory
   * updates (such as PWF3 `PEER_DIR_DELTA`, relays, or peer replacements).
   * Deduplicates unchanged identities so routine refreshes emit no log noise.
   */
  recordPeerIdentity(params: {
    peerId: string;
    protocol: "pwf3" | "legacy" | "relayed";
    appVersion?: string;
    build?: FederationBuildInfo;
  }): void {
    if (!this.otlp) return;
    const peerId = sanitizeIdentifier(params.peerId);
    const signature = peerIdentitySignature(params);
    if (!signature) {
      this.lastLoggedPeerIdentity.delete(peerId);
      return;
    }
    if (this.lastLoggedPeerIdentity.get(peerId) === signature) {
      return;
    }
    this.rememberLoggedPeerIdentity(peerId, signature);
    this.otlp.recordLogEvent({
      severity: "INFO",
      body: "federation.peer.identity",
      attributes: {
        ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
        protocol: params.protocol,
        ...otlpPeerBuildAttributes(params),
      },
    });
  }

  clearPeerIdentity(peerId: string): void {
    this.lastLoggedPeerIdentity.delete(sanitizeIdentifier(peerId));
  }

  private rememberLoggedPeerIdentity(peerId: string, signature: string): void {
    if (!this.lastLoggedPeerIdentity.has(peerId) && this.lastLoggedPeerIdentity.size >= MAX_TRACKED_PEERS) {
      const oldest = this.lastLoggedPeerIdentity.keys().next().value;
      if (oldest !== undefined) this.lastLoggedPeerIdentity.delete(oldest);
    }
    this.lastLoggedPeerIdentity.set(peerId, signature);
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
        ...(this.otlp.peerAlias ? { peer: this.otlp.peerAlias(peerId) } : {}),
        protocol: "pwf3",
      },
    });
  }

  get requestRecorder() {
    return this.otlp;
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

  // Sample once at export time, including after a burst of reconnects.
  private syncConnectionGauges(): void {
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
      carrier: tracked.carrier,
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
      carrier: tracked.carrier,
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
    localBuild?: FederationBuildInfo;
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
      const peerAppVersion = sanitizeFederationAppVersion(peer.host?.appVersion);
      const peerBuild = sanitizeFederationBuildInfo(peer.host?.build);
      allPeers.push({
        peerId: peer.id,
        label: peer.label,
        status: peer.status,
        protocol,
        protocolVersion: pwf3 ? PWF3_VERSION : peer.protocolVersion,
        ...(protocol !== "disconnected" && (pwf3?.direction || activeConn?.direction)
          ? { direction: pwf3?.direction ?? activeConn?.direction }
          : {}),
        ...(peerAppVersion ? { appVersion: peerAppVersion } : {}),
        ...(peerBuild ? { build: peerBuild } : {}),
        ...(pwf3
          ? {
              connectedAt: pwf3.connectedAt,
              uptimeMs: Math.max(0, capturedAt - pwf3.connectedAt),
              zstdEnabled: pwf3.zstdEnabled,
              pwf3Features: [...pwf3.features],
              pwf3Profiles: { ...pwf3.profiles },
              ...carrierSummary(pwf3),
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
        ...carrierSummary(pwf3),
        ...(compression ? { compression } : {}),
      });
    }

    const peersTruncated = allPeers.length > MAX_TELEMETRY_PEERS_RESULT;
    const peers = allPeers.slice(0, MAX_TELEMETRY_PEERS_RESULT);
    // Navigation groups name a peer by its process-lifetime OTLP alias.
    // Summarize first: it can allocate the alias `peers` then reports.
    const recentTraffic60s = summarizeFederationTrafficHistory(
      { peerId: filterPeer, limit: params.topTalkersLimit, localInstanceId: params.health.instanceId,
        peerAlias: federationPeerAlias },
      capturedAt,
    );
    if (this.otlp) {
      for (const peer of peers) peer.otlpPeer = knownFederationPeerAlias(peer.peerId);
    }

    const localAppVersion = sanitizeFederationAppVersion(params.localAppVersion);
    const localBuild = sanitizeFederationBuildInfo(params.localBuild);
    return {
      capturedAt,
      byteAccounting: FEDERATION_BYTE_ACCOUNTING,
      federationEnabled: params.health.enabled,
      ...(params.health.instanceId ? { localInstanceId: params.health.instanceId } : {}),
      ...(localAppVersion ? { localAppVersion } : {}),
      ...(localBuild ? { localBuild } : {}),
      otlpExporter: this.otlp
        ? { ...this.otlp.status(), source: this.otlpSource }
        : { enabled: false, source: "disabled" },
      peers,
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
      dataByteCount: uncompressedBytes,
      lane,
      frameType,
      ...(meta?.routed ? { routed: true } : {}),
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
