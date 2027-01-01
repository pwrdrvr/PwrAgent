import type { Context } from "@opentelemetry/api";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  installRecorder,
  type GithubHostKind,
  type GithubPollingTelemetryEvent,
  type Operation,
  type Outcome,
  type QueueMode,
  type Refresh,
} from "@pwragent/shared/app-observability";
import {
  type FederationBuildInfo,
  type FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import type { FederationOtlpErrorKind } from "@pwragent/shared/contracts/federation-tools";
import {
  clampOtlpExportIntervalMs,
  normalizeOtlpEndpoint,
  OTLP_EXPORT_ALLOW_REMOTE_ENV,
  OTLP_EXPORT_ENDPOINT_ENV,
  OTLP_EXPORT_INTERVAL_DEFAULT_MS,
  OTLP_EXPORT_INTERVAL_MAX_MS,
  OTLP_EXPORT_INTERVAL_MIN_MS,
  OTLP_EXPORT_INTERVAL_MS_ENV,
} from "@pwragent/shared/otlp-export";
import type { RendererBatch } from "@pwragent/shared/renderer-metrics";
import { getMainLogger } from "../log";
import type { FederationRouteResult } from "./federation-router";
import { standaloneRequestMetrics } from "./federation-standalone-request-metrics";
import {
  OtlpSdkMetricsPipeline,
  rendererGauges,
  type MetricsSnapshot,
  type OtlpMetricsPayload,
  type WindowGauges,
} from "./otlp-sdk-metrics";
import {
  MAX_PENDING_SPANS,
  OtlpSdkLogPipeline,
  OtlpSdkTracePipeline,
  type SpanMeasurement,
} from "./otlp-sdk-signals";
import {
  classifyOtlpExportError,
  DynamicOtlpResource,
  safeNonNegInt,
  sanitizeOtlpAttrValue,
  type OtlpFetch,
  type OtlpPipelineOptions,
  type OtlpSignalKind,
} from "./otlp-sdk-transport";

export { FEDERATION_BYTE_ACCOUNTING, type OtlpMetricsPayload } from "./otlp-sdk-metrics";
export { type OtlpLogsPayload } from "./otlp-sdk-signals";
export { type OtlpFetch } from "./otlp-sdk-transport";

export const PWF3_OTLP_ENDPOINT_ENV = OTLP_EXPORT_ENDPOINT_ENV;
export const PWF3_OTLP_INTERVAL_MS_ENV = OTLP_EXPORT_INTERVAL_MS_ENV;
export const PWF3_OTLP_ALLOW_REMOTE_ENV = OTLP_EXPORT_ALLOW_REMOTE_ENV;

const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_BACKOFF_MS = 120_000;
const MAX_REFRESH_SPANS = 65;
const SLOW_OPERATION_MS = 10;

// Match the lifetime of service.instance.id, even across exporter toggles.
// Never recycle a label for a different machine in the same time series.
const peers = new Map<string, string>();
const MAX_PEERS = 64;

/** The opaque process-lifetime alias that OTLP and local aggregates share. */
export function federationPeerAlias(id: string): string {
  return peerLabel(id);
}

/** An alias already allocated, without allocating one. */
export function knownFederationPeerAlias(id: string): string | undefined {
  return peers.get(id) ?? (peers.size >= MAX_PEERS ? "other" : undefined);
}

function peerLabel(id: string): string {
  const known = peers.get(id);
  if (known) return known;
  if (peers.size >= MAX_PEERS || id.length > 128) return "other";
  const label = "peer-" + (peers.size + 1);
  peers.set(id, label);
  return label;
}

const allowedRefreshTriggers = new Set([
  "user",
  "scheduled",
  "post-turn",
  "demand",
  "refresh",
  "continuation",
  "rebaseline",
  "pins",
  "renderer",
  "owner",
  "remote",
]);

const log = getMainLogger("pwragent:federation-otlp");

export type Pwf3OtlpConfig =
  | { enabled: false; invalidReason?: string }
  | { enabled: true; endpoint: string; intervalMs: number; timeoutMs: number };

export type Pwf3OtlpStatus = {
  enabled: boolean;
  endpoint?: string;
  intervalMs?: number;
  exportedBatches?: number;
  failedBatches?: number;
  lastExportAt?: number;
  lastErrorAt?: number;
  lastErrorKind?: FederationOtlpErrorKind;
  /** HTTP status of the last rejected export. */
  lastErrorStatus?: number;
  /** Failed attempts since the last delivered export; 0 when healthy. */
  consecutiveFailures?: number;
  /** Items rejected by the collector in HTTP 200 OTLP partialSuccess replies. */
  partialRejections?: number;
};

/**
 * Validate and normalize an opt-in OTLP/HTTP endpoint URL.
 * Rejects embedded credentials, query strings, fragments, and non-loopback
 * destinations unless `allowRemote` is set with HTTPS.
 */
export function resolvePwf3OtlpConfig(
  env: Record<string, string | undefined> = process.env,
): Pwf3OtlpConfig {
  const raw = env[PWF3_OTLP_ENDPOINT_ENV]?.trim();
  if (!raw) return { enabled: false };
  const normalized = normalizeOtlpEndpoint(raw, {
    allowRemote: env[PWF3_OTLP_ALLOW_REMOTE_ENV]?.trim() === "1",
  });
  if (!normalized.ok) return { enabled: false, invalidReason: normalized.reason };
  const rawInterval = env[PWF3_OTLP_INTERVAL_MS_ENV]?.trim();
  return {
    enabled: true,
    endpoint: normalized.endpoint,
    intervalMs: clampOtlpExportIntervalMs(rawInterval ? Number(rawInterval) : undefined),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

export interface Pwf3OtlpExporterOptions {
  endpoint: string;
  intervalMs?: number;
  timeoutMs?: number;
  instanceId?: string;
  appVersion?: string;
  build?: FederationBuildInfo;
  hostName?: string;
  profileName?: string;
  now?: () => number;
  monotonicNow?: () => number;
  beforeFlush?: () => void;
  fetchImpl?: OtlpFetch;
}

type RefreshTrace = {
  pending: Array<{ parent: number; measurement?: SpanMeasurement }>;
  writes: Array<{ parent: number; measurement: SpanMeasurement }>;
};

type RefreshContext = {
  attributes?: Record<string, string>;
  slot: number;
  trace: RefreshTrace;
  closed: boolean;
};

// Only routine writes are expendable leaves. Keeping them separate lets us
// reclaim a slot in constant time without renumbering any parent references.
function reserveSpan(trace: RefreshTrace, parent: number): number {
  if (trace.pending.length >= MAX_REFRESH_SPANS) return -1;
  if (trace.pending.length + trace.writes.length >= MAX_REFRESH_SPANS) trace.writes.pop();
  return trace.pending.push({ parent }) - 1;
}

function isRoutine(name: Operation, elapsedMs: number, result: Outcome): boolean {
  return name !== "sqlite.rollback" && result === "ok" && elapsedMs < SLOW_OPERATION_MS;
}

/**
 * OpenTelemetry JS SDK-backed OTLP/HTTP JSON exporter for PwrAgent metrics,
 * traces, and lifecycle logs. Compatible with Aspire Dashboard, Grafana LGTM,
 * and Jaeger v2 over `/v1/metrics`, `/v1/traces`, and `/v1/logs`.
 *
 * Strictly bounded cardinality, content-free attributes only, non-blocking
 * flush with exponential backoff when the local collector is offline.
 */
export class Pwf3OtlpExporter {
  private readonly endpoint: string;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly startTimeMs: number;
  private readonly resource: DynamicOtlpResource;
  private readonly metrics: OtlpSdkMetricsPipeline;
  private readonly logs: OtlpSdkLogPipeline;
  private readonly traces: OtlpSdkTracePipeline;
  private beforeFlush?: () => void;

  private readonly activeConnections = new Map<"pwf3" | "legacy", number>([
    ["pwf3", 0],
    ["legacy", 0],
  ]);
  private readonly githubSlowModeHosts = new Map<GithubHostKind, number>();

  private readonly windows = new Map<number, WindowGauges>();
  private readonly live: WindowGauges = { transcripts: 0, items: 0, retained_bytes: 0 };

  private timer?: ReturnType<typeof setInterval>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private detach?: () => void;
  private stopController = new AbortController();
  private stopped = false;
  private flushing = false;
  private consecutiveFailures = 0;
  private nextAllowedExportAtMono = -Infinity;
  private exportedBatches = 0;
  private failedBatches = 0;
  private partialRejections = 0;
  private readonly warnedPartial = new Set<OtlpSignalKind>();
  private lastExportAt?: number;
  private lastErrorAt?: number;
  private lastError?: { kind: FederationOtlpErrorKind; status?: number };
  private revision = 0;
  private exportedRevision = 0;
  private lag = 0;

  private readonly context = new AsyncLocalStorage<RefreshContext>();
  readonly navigationBytes = new WeakMap<object, number>();

  constructor(options: Pwf3OtlpExporterOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.intervalMs = Math.max(
      OTLP_EXPORT_INTERVAL_MIN_MS,
      Math.min(options.intervalMs ?? OTLP_EXPORT_INTERVAL_DEFAULT_MS, OTLP_EXPORT_INTERVAL_MAX_MS),
    );
    this.now = options.now ?? (() => Date.now());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.beforeFlush = options.beforeFlush;
    this.startTimeMs = this.now();

    this.resource = new DynamicOtlpResource({
      appVersion: options.appVersion,
      build: options.build,
      hostName: options.hostName,
      profileName: options.profileName,
    });
    const pipelineOptions: OtlpPipelineOptions = {
      endpoint: this.endpoint,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      resource: this.resource,
      fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
      getStopSignal: () => this.stopController.signal,
      onPartialSuccess: (signal, rejectedCount) => {
        this.partialRejections += rejectedCount;
        if (!this.warnedPartial.has(signal)) {
          this.warnedPartial.add(signal);
          log.warn("federation OTLP collector partially rejected batch", {
            signal,
            rejectedCount,
          });
        }
      },
    };
    this.metrics = new OtlpSdkMetricsPipeline(pipelineOptions);
    this.logs = new OtlpSdkLogPipeline(pipelineOptions);
    this.traces = new OtlpSdkTracePipeline(pipelineOptions);
  }

  setBeforeFlush(hook?: () => void): void {
    this.beforeFlush = hook;
  }

  setResourceIdentity(identity: {
    instanceId?: string;
    appVersion?: string;
    build?: FederationBuildInfo;
    hostName?: string;
    profileName?: string;
  }): void {
    this.resource.setIdentity(identity);
  }

  renderer(window: number, batch?: RendererBatch): void {
    if (this.stopped) return;
    const previous = this.windows.get(window);
    if (!previous && !batch) return;
    // The latest snapshot replaces only this window. Heartbeat flushes never
    // scan inactive windows, and repeated closes cannot subtract twice.
    const snapshot = previous ?? { transcripts: 0, items: 0, retained_bytes: 0 };
    for (const key of rendererGauges) {
      const value = safeNonNegInt(batch?.[key] ?? 0);
      this.live[key] += value - snapshot[key];
      snapshot[key] = value;
    }
    if (!batch) {
      this.windows.delete(window);
    } else {
      if (!previous) this.windows.set(window, snapshot);
      this.metrics.addRendererBatch(batch);
    }
    this.revision++;
  }

  /** Resolve or allocate the process-lifetime opaque peer alias for OTLP logs/metrics. */
  peerAlias(id: string): string {
    return peerLabel(id);
  }

  operatorQueue(
    ownerId: string | undefined,
    operation: "refresh" | "list" | "listPending",
    mode: QueueMode,
    scopes: number,
  ): void {
    if (this.stopped) return;
    const owner = ownerId ? peerLabel(ownerId) : "local";
    this.metrics.addOperatorQueue(owner, operation, mode, scopes);
    this.revision++;
  }

  async traceRequest(
    peerId: string,
    request: FederationRequestEnvelope,
    route: () => Promise<FederationRouteResult>,
  ): Promise<FederationRouteResult> {
    if (this.stopped) return route();
    const signal = this.stopController.signal;
    const traceState: RefreshTrace = { pending: [], writes: [] };
    const context: RefreshContext = { slot: reserveSpan(traceState, -1), trace: traceState, closed: false };
    const start = performance.now();
    let outcome: Outcome = "error";
    try {
      const result = await this.context.run(context, route);
      if (signal.aborted) return result;
      const peer = peerLabel(peerId);
      // The router authenticates the claimed origin before handling or forwarding.
      // A refusal gives us only the transport peer.
      const accepted = result.status !== "rejected";
      const origin = accepted && request.sourceInstanceId ? peerLabel(request.sourceInstanceId) : "unknown";
      const owner = result.status === "relayed"
        ? peerLabel(result.targetInstanceId)
        : accepted
          ? "local"
          : "unknown";
      const { method, mode, attributes } = standaloneRequestMetrics(request, result);
      const attrs = {
        peer,
        origin,
        owner,
        method,
        mode,
        route: result.status,
      };
      this.metrics.addRequest(attrs);
      context.attributes = attributes.length
        ? { ...attrs, ...Object.fromEntries(attributes) }
        : attrs;
      if (accepted) outcome = "ok";
      return result;
    } finally {
      context.closed = true;
      if (!signal.aborted) {
        this.recordOperation("federation.request", performance.now() - start, outcome, undefined, context);
      }
      traceState.pending.length = traceState.writes.length = 0;
    }
  }

  async refresh<T>(
    name: Refresh,
    trigger: string | undefined,
    load: () => Promise<T>,
    sentAt?: number,
  ): Promise<T> {
    if (this.stopped) return load();
    const signal = this.stopController.signal;
    const parent = this.activeContext();
    const traceState = parent?.trace ?? { pending: [], writes: [] };
    const slot = reserveSpan(traceState, parent?.slot ?? -1);
    const context: RefreshContext = { slot, trace: traceState, closed: false };
    const start = performance.now();
    const reason = trigger && allowedRefreshTriggers.has(trigger) ? trigger : "other";
    let outcome: Outcome = "error";
    try {
      const value = await this.context.run(context, load);
      if (signal.aborted) return value;
      outcome = "ok";
      try {
        const record = value as Record<string, unknown> | undefined;
        const page = record && Array.isArray(record.entries) ? record : undefined;
        const rows = Array.isArray(value)
          ? value
          : page
            ? [page.modelGroups, page.directories, page.entries].find(Array.isArray)
            : [record?.threads, record?.prs, record?.projects, record?.observations].find(Array.isArray);
        let bytes = page && this.navigationBytes.get(page);
        if (bytes === undefined) {
          bytes = Buffer.byteLength(JSON.stringify(value) ?? "");
          // Remote and window-delta snapshots may not have a local owner measurement.
          if (page) this.navigationBytes.set(page, bytes);
        }
        this.metrics.addRefresh(name, reason, rows?.length ?? 0, bytes);
      } catch {
        // Non-JSON results must still reach their caller.
      }
      return value;
    } finally {
      context.closed = true;
      if (!signal.aborted) {
        const elapsed = performance.now() - start;
        const end = this.now();
        const queued = typeof sentAt === "number" && sentAt <= end && sentAt >= end - 300_000;
        this.recordOperation(name, queued ? end - sentAt : elapsed, outcome, reason, context, end);
      }
      if (!parent) {
        traceState.pending.length = 0;
        traceState.writes.length = 0;
      }
    }
  }

  private activeContext(): RefreshContext | undefined {
    const current = this.context.getStore();
    return current && !current.closed && current.trace.pending.length ? current : undefined;
  }

  recordOperation(
    name: Operation,
    elapsedMs: number,
    result: Outcome,
    reason?: string,
    current?: RefreshContext,
    endMs = this.now(),
  ): void {
    if (this.stopped) return;
    this.metrics.recordOperationDuration(name, elapsedMs, result, reason);
    this.revision++;
    if (this.traces.pendingCount >= MAX_PENDING_SPANS) return;
    const parent = current ? undefined : this.activeContext();
    if (parent) {
      const { pending, writes } = parent.trace;
      if ((name === "sqlite.write" || name === "sqlite.write.implicit") && isRoutine(name, elapsedMs, result)) {
        if (pending.length + writes.length < MAX_REFRESH_SPANS) {
          writes.push({ parent: parent.slot, measurement: { name, elapsedMs, result, reason, endMs } });
        }
      } else {
        const slot = reserveSpan(parent.trace, parent.slot);
        if (slot >= 0) pending[slot].measurement = { name, elapsedMs, result, reason, endMs };
      }
      return;
    }
    if (current) {
      const reserved = current.trace.pending[current.slot];
      if (!reserved) return;
      reserved.measurement = { name, elapsedMs, result, reason, endMs, attributes: current.attributes };
      if (current.slot !== 0) return;
    }
    // Defer SDK span creation until the root sampling decision.
    if (
      isRoutine(name, elapsedMs, result)
      && Math.random() >= 1 / 256
      && !current?.trace.pending.some(({ measurement: child }) =>
        child && !isRoutine(child.name, child.elapsedMs, child.result))
    ) {
      return;
    }
    if (!current) {
      this.traces.emitSpan({ name, elapsedMs, result, reason, endMs });
      return;
    }
    const contexts: Array<Context | undefined> = [];
    for (const [slot, child] of current.trace.pending.entries()) {
      if (this.traces.pendingCount >= MAX_PENDING_SPANS) break;
      // Detached work may still be running when this root finishes.
      if (!child.measurement || (slot > 0 && !contexts[child.parent])) continue;
      contexts[slot] = this.traces.emitSpan(child.measurement, contexts[child.parent]);
    }
    // Give outcomes priority even when the global queue has fewer slots left.
    for (const write of current.trace.writes) {
      if (this.traces.pendingCount >= MAX_PENDING_SPANS) break;
      const parentContext = contexts[write.parent];
      if (parentContext) this.traces.emitSpan(write.measurement, parentContext);
    }
  }

  start(): void {
    this.stopped = false;
    if (this.stopController.signal.aborted) {
      this.stopController = new AbortController();
    }
    if (this.timer) return;
    this.detach = installRecorder(this);
    this.metrics.recordEventLoopStall(0);
    let previous = this.monotonicNow();
    this.heartbeat = setInterval(() => {
      const now = this.monotonicNow();
      const lag = Math.max(0, now - previous - 1000);
      previous = now;
      this.lag = Math.max(this.lag, lag);
      if (lag > 2000) {
        this.metrics.recordEventLoopStall(1);
        this.recordOperation("event_loop.stall", lag, "ok");
      }
      this.revision++;
    }, 1000);
    this.heartbeat.unref?.();
    this.timer = setInterval(() => {
      void this.flush();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.detach?.();
    this.detach = undefined;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.traces.clear();
    // Closed windows cannot signal destruction while the recorder is detached.
    // Preserve cumulative events, but require fresh snapshots on restart.
    if (this.windows.size) {
      this.windows.clear();
      for (const key of rendererGauges) this.live[key] = 0;
      this.revision++;
    }
    this.stopped = true;
    this.stopController.abort();
    this.context.disable();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Permanently shut down SDK providers when this exporter is replaced or disabled. */
  dispose(): void {
    this.stop();
    void Promise.allSettled([
      this.metrics.shutdown(),
      this.logs.shutdown(),
      this.traces.shutdown(),
    ]);
  }

  status(): Pwf3OtlpStatus {
    return {
      enabled: true,
      endpoint: this.endpoint,
      intervalMs: this.intervalMs,
      exportedBatches: this.exportedBatches,
      failedBatches: this.failedBatches,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.lastExportAt !== undefined ? { lastExportAt: this.lastExportAt } : {}),
      ...(this.lastErrorAt !== undefined ? { lastErrorAt: this.lastErrorAt } : {}),
      ...(this.lastError ? { lastErrorKind: this.lastError.kind } : {}),
      ...(this.lastError?.status !== undefined ? { lastErrorStatus: this.lastError.status } : {}),
      ...(this.partialRejections > 0 ? { partialRejections: this.partialRejections } : {}),
    };
  }

  setActiveConnections(protocol: "pwf3" | "legacy", count: number): void {
    const safe = safeNonNegInt(count);
    if (this.activeConnections.get(protocol) !== safe) {
      this.activeConnections.set(protocol, safe);
      this.revision += 1;
    }
  }

  recordFrame(params: {
    peerId: string;
    protocol: "pwf3" | "legacy";
    direction: "sent" | "received";
    lane: string;
    frameType: string;
    wireBytes: number;
    uncompressedBytes?: number;
    compressed?: boolean;
    method?: string;
    error?: string;
    latencyMs?: number;
  }): void {
    this.metrics.recordFrame({ ...params, peer: peerLabel(params.peerId) });
    this.revision += 1;
  }

  recordRefusal(params: { peerId?: string; reason: string; surface?: string }): void {
    const reason = sanitizeOtlpAttrValue(params.reason, 64);
    const surface = sanitizeOtlpAttrValue(params.surface ?? "federation", 48);
    this.metrics.recordRefusal(reason, surface);
    this.recordLogEvent({
      severity: "WARN",
      body: "federation.refusal",
      attributes: {
        reason,
        surface,
      },
    });
    this.revision += 1;
  }

  recordGithubPolling(event: GithubPollingTelemetryEvent): void {
    if (this.stopped) return;
    this.metrics.recordGithubPolling(event);
    if (event.kind === "slow_mode") {
      this.githubSlowModeHosts.set(event.hostKind, safeNonNegInt(event.activeHosts));
      this.recordLogEvent({
        severity: event.transition === "exited" ? "INFO" : "WARN",
        body: `github.polling.slow_mode.${event.transition}`,
        attributes: {
          "host.kind": event.hostKind,
          "failure.kind": event.failureKind,
          ...(event.waitMs !== undefined ? { wait_ms: safeNonNegInt(event.waitMs) } : {}),
          ...(event.durationMs !== undefined ? { duration_ms: safeNonNegInt(event.durationMs) } : {}),
          ...(event.consecutiveFailures !== undefined
            ? { consecutive_failures: safeNonNegInt(event.consecutiveFailures) }
            : {}),
          ...(event.failedCycles !== undefined ? { failed_cycles: safeNonNegInt(event.failedCycles) } : {}),
          active_hosts: safeNonNegInt(event.activeHosts),
        },
      });
    } else {
      if (!this.githubSlowModeHosts.has(event.hostKind)) {
        this.githubSlowModeHosts.set(event.hostKind, 0);
      }
      if (event.outcome === "error") {
        this.recordLogEvent({
          severity: "WARN",
          body: "github.polling.poll.failed",
          attributes: {
            "host.kind": event.hostKind,
            operation: event.operation,
            "failure.kind": event.failureKind ?? "server_error",
            ...(event.attempts !== undefined ? { attempts: safeNonNegInt(event.attempts) } : {}),
            ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
            ...(event.reconnectBypass !== undefined ? { reconnect_bypass: event.reconnectBypass } : {}),
          },
        });
      }
    }
    this.revision += 1;
  }

  recordLogEvent(params: {
    severity: "INFO" | "WARN";
    body: string;
    attributes: Record<string, string | number | boolean | undefined>;
  }): void {
    this.logs.emit({
      timestampMs: Math.max(this.startTimeMs, this.now()),
      severity: params.severity,
      body: params.body,
      attributes: params.attributes,
    });
    // Include an initial gauge snapshot with the runtime enable log. Later
    // logs have their own queue and do not invalidate cumulative metrics.
    if (this.revision === 0) this.revision++;
  }

  private captureSnapshot(lagValue: number): MetricsSnapshot {
    const githubSlowModeHosts = this.githubSlowModeHosts.size > 0
      ? Object.fromEntries(this.githubSlowModeHosts.entries()) as Partial<Record<GithubHostKind, number>>
      : undefined;
    return {
      started: Boolean(this.detach),
      pwf3Connections: this.activeConnections.get("pwf3") ?? 0,
      legacyConnections: this.activeConnections.get("legacy") ?? 0,
      live: { ...this.live },
      lag: lagValue,
      ...(githubSlowModeHosts ? { githubSlowModeHosts } : {}),
    };
  }

  async collectMetricsPayload(): Promise<OtlpMetricsPayload> {
    this.beforeFlush?.();
    return await this.metrics.collectPayload(this.captureSnapshot(this.lag));
  }

  /**
   * `force` skips the backoff window for an operator's explicit request, such
   * as Send now after starting the collector. Timer flushes keep backing off.
   */
  async flush(options?: { force?: boolean }): Promise<boolean> {
    if (this.flushing || this.stopped) return false;
    const monoNow = this.monotonicNow();
    if (!options?.force && monoNow < this.nextAllowedExportAtMono) {
      return false;
    }
    this.beforeFlush?.();
    const isDirty = this.revision !== this.exportedRevision;
    if (!isDirty && this.logs.pendingCount === 0 && this.traces.pendingCount === 0) {
      return true;
    }
    this.flushing = true;
    const stopSignal = this.stopController.signal;
    const targetRevision = this.revision;
    const logsToSend = this.logs.drainBatch();
    let logsDelivered = logsToSend.length === 0;
    let pendingPeak = 0;
    try {
      if (isDirty) {
        pendingPeak = this.lag;
        this.lag = 0;
        const resourceMetrics = await this.metrics.collectResourceMetrics(
          this.captureSnapshot(pendingPeak),
        );
        if (this.stopped || stopSignal.aborted) {
          this.lag = Math.max(this.lag, pendingPeak);
          this.logs.requeue(logsToSend);
          return false;
        }
        await this.metrics.exportMetrics(resourceMetrics);
        if (this.stopped || stopSignal.aborted) {
          // A restart keeps this exporter: its logs wait for the next flush.
          this.logs.requeue(logsToSend);
          return false;
        }
        pendingPeak = 0;
        this.exportedRevision = Math.max(this.exportedRevision, targetRevision);
      }
      if (logsToSend.length > 0) {
        await this.logs.exportBatch(logsToSend);
        logsDelivered = true;
        if (this.stopped || stopSignal.aborted) {
          return false;
        }
      }
      if (this.traces.pendingCount > 0) {
        // Keep the in-flight prefix in the bounded queue until acknowledged.
        // A concurrent recording can only append after this snapshot.
        const spans = this.traces.snapshot();
        await this.traces.exportBatch(spans);
        if (stopSignal.aborted) return false;
        this.traces.acknowledge(spans.length);
      }
      if (this.consecutiveFailures > 0) {
        log.info("federation OTLP collector recovered", {
          endpoint: this.endpoint,
          priorFailures: this.consecutiveFailures,
        });
      }
      this.consecutiveFailures = 0;
      this.nextAllowedExportAtMono = -Infinity;
      this.exportedBatches += 1;
      this.lastExportAt = this.now();
      return true;
    } catch (error) {
      // Logs a stop aborted were not delivered either, and the exporter
      // survives a Federation restart, so they go back on the queue.
      if (!logsDelivered && logsToSend.length > 0) {
        this.logs.requeue(logsToSend);
      }
      // Heartbeats continue while the POST is in flight. Retain both peaks
      // until metrics succeed, independently of later log or trace failures.
      this.lag = Math.max(this.lag, pendingPeak);
      if (this.stopped || stopSignal.aborted) {
        return false;
      }
      this.lastError = classifyOtlpExportError(error);
      this.consecutiveFailures += 1;
      this.failedBatches += 1;
      this.lastErrorAt = this.now();
      const backoffMs = Math.min(
        MAX_BACKOFF_MS,
        this.intervalMs * 2 ** Math.min(this.consecutiveFailures - 1, 5),
      );
      this.nextAllowedExportAtMono = this.monotonicNow() + backoffMs;
      if (this.consecutiveFailures === 1) {
        log.warn("federation OTLP export failed; backing off silently until collector is reachable", {
          endpoint: this.endpoint,
          backoffMs,
        });
      }
      return false;
    } finally {
      this.flushing = false;
    }
  }
}
