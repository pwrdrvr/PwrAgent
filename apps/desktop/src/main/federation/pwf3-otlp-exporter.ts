import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import { rendererFields, type RendererBatch } from "@pwragent/shared/renderer-metrics";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { installRecorder, type Operation, type Outcome, type QueueMode, type Refresh } from "@pwragent/shared/app-observability";
import {
  sanitizeFederationBuildInfo,
  type FederationBuildInfo,
  type FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import type { FederationNavigationPageRequest, FederationNavigationPageResult } from "@pwragent/shared/contracts/navigation";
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
import type { FederationRouteResult } from "./federation-router";
import { getMainLogger } from "../log";
import { safeNavigationDiagnosticTrigger } from "../../shared/navigation-diagnostic-cause";

export const PWF3_OTLP_ENDPOINT_ENV = OTLP_EXPORT_ENDPOINT_ENV;
export const PWF3_OTLP_INTERVAL_MS_ENV = OTLP_EXPORT_INTERVAL_MS_ENV;
export const PWF3_OTLP_ALLOW_REMOTE_ENV = OTLP_EXPORT_ALLOW_REMOTE_ENV;

const DEFAULT_INTERVAL_MS = OTLP_EXPORT_INTERVAL_DEFAULT_MS;
const MIN_INTERVAL_MS = OTLP_EXPORT_INTERVAL_MIN_MS;
const MAX_INTERVAL_MS = OTLP_EXPORT_INTERVAL_MAX_MS;
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_BACKOFF_MS = 120_000;
const MAX_METRIC_SERIES = 512;
const MAX_PENDING_LOGS = 64;
const MAX_REFRESH_SPANS = 65;
const SLOW_OPERATION_MS = 10;
let processInstanceId: string | undefined;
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

const requestMethods = new Set(["operatorRequests.list", "operatorRequests.listPending", "operatorRequests.markSeen",
  "operatorRequests.reply", "resourceCheckouts.authority.v2", FEDERATION_BACKEND_METHODS.getNavigationQueryPage, FEDERATION_BACKEND_METHODS.readThread]);

const navigationKinds = new Set(["directory-index", "directory", "lens", "children", "group-members", "exact",
  "search", "messaging-threads", "messaging-projects", "model-inventory", "star-map", "star-map-geometry"]);
const navigationReasons = new Set(["demand", "refresh", "continuation", "rebaseline", "pins"]);

function navigationSpanAttributes(request: FederationRequestEnvelope, result: FederationRouteResult) {
  const input = request.params as FederationNavigationPageRequest | undefined;
  const kind = input?.query?.kind;
  const reason = input?.readReason;
  const trigger = safeNavigationDiagnosticTrigger(input?.diagnostic?.trigger)
    ?? (reason && navigationReasons.has(reason) ? reason : "other");
  const attrs = [kvString("navigation.query", kind && navigationKinds.has(kind) ? kind : "other"),
    kvString("navigation.trigger", trigger)];
  const page = result.status === "handled" ? result.response?.result as FederationNavigationPageResult | undefined : undefined;
  if (page) {
    attrs.push(kvString("navigation.reply", page.unchanged || page.rangeUnchanged ? "unchanged"
      : page.ownerPagePatch?.base !== undefined ? "delta" : "full"),
    kvString("navigation.metadata", page.ownerPagePatch?.metadataUnchanged ? "reused" : page.metadataDependencies ? "inline" : "none"),
    // At most NAVIGATION_RANGE_REVALIDATION_MAX_PAGES pages ride on one reply.
    kvString("navigation.range", String(page.ownerRangePages?.length ?? 0)));
  }
  return attrs;
}

function requestMode(method: string, request: FederationRequestEnvelope, result: FederationRouteResult): string {
  const input = request.params as Record<string, unknown> | undefined;
  const reply = result.status === "handled" ? result.response?.result as Record<string, unknown> | undefined : undefined;
  if (method === "operatorRequests.list" || method === "operatorRequests.listPending") {
    if (reply?.batch === "split") return "split";
    if (Array.isArray(input?.batchThreads) || Array.isArray(input?.additionalThreads)) return "batch";
    return input?.threadId ? "thread" : "full";
  }
  if (method === "resourceCheckouts.authority.v2" && input?.operation === "catalog") {
    if (reply?.unchanged === true) return "unchanged";
    return input.ifRevision ? "conditional" : "catalog";
  }
  return "other";
}
const MAX_ATTRIBUTE_LENGTH = 128;

const RPC_DURATION_BOUNDS_MS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 15_000, 60_000,
] as const;

// Keep the established RPC buckets. Local operations (especially SQLite)
// frequently finish in microseconds, well below the first RPC boundary.
const OPERATION_DURATION_BOUNDS_MS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, ...RPC_DURATION_BOUNDS_MS,
] as const;

// Count gauges with unit "1" translate to *_ratio in Prometheus. Describe
// the counted object instead, and leave units out of duration names.
const rendererGauges = ["transcripts", "items", "retained_bytes"] as const;
type WindowGauges = Pick<RendererBatch, typeof rendererGauges[number]>;
const rendererSignals = {
  commits: ["commits", "{commit}"],
  paints: ["paints", "{paint}"],
  long_tasks: ["long_tasks", "{task}"],
  commit_ms: ["commit.duration", "ms"],
  paint_ms: ["paint.duration", "ms"],
  long_task_ms: ["long_task.duration", "ms"],
  transcripts: ["transcripts", "{transcript}"],
  items: ["items", "{item}"],
  retained_bytes: ["retained_bytes", "By"],
} as const satisfies Record<keyof RendererBatch, readonly [string, string]>;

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
};

class OtlpHttpError extends Error {
  constructor(readonly status: number) {
    super(`OTLP export HTTP ${status}`);
  }
}

/** A content-free failure category: never the error message or URL. */
function classifyExportError(error: unknown): { kind: FederationOtlpErrorKind; status?: number } {
  if (error instanceof OtlpHttpError) return { kind: "rejected", status: error.status };
  const name = error instanceof Error || error instanceof DOMException ? error.name : undefined;
  return { kind: name === "TimeoutError" ? "timeout" : "unreachable" };
}

type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { boolValue: boolean };

type OtlpKeyValue = {
  key: string;
  value: OtlpAttributeValue;
};

type OtlpSumDataPoint = {
  attributes: OtlpKeyValue[];
  startTimeUnixNano: string;
  timeUnixNano: string;
} & ({ asInt: string; asDouble?: never } | { asDouble: number; asInt?: never });

type OtlpGaugeDataPoint = {
  attributes: OtlpKeyValue[];
  timeUnixNano: string;
  asInt: string;
};

type OtlpHistogramDataPoint = {
  attributes: OtlpKeyValue[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  count: string;
  sum: number;
  bucketCounts: string[];
  explicitBounds: number[];
};

type OtlpMetric =
  | {
      name: string;
      unit: string;
      description?: string;
      sum: {
        aggregationTemporality: 2;
        isMonotonic: true;
        dataPoints: OtlpSumDataPoint[];
      };
    }
  | {
      name: string;
      unit: string;
      gauge: {
        dataPoints: OtlpGaugeDataPoint[];
      };
    }
  | {
      name: string;
      unit: string;
      histogram: {
        aggregationTemporality: 2;
        dataPoints: OtlpHistogramDataPoint[];
      };
    };

export type OtlpMetricsPayload = {
  resourceMetrics: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeMetrics: Array<{
      scope: { name: string; version: string };
      metrics: OtlpMetric[];
    }>;
  }>;
};

type OtlpLogRecord = {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: 9 | 13;
  severityText: "INFO" | "WARN";
  body: { stringValue: string };
  attributes: OtlpKeyValue[];
};

export type OtlpLogsPayload = {
  resourceLogs: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeLogs: Array<{
      scope: { name: string; version: string };
      logRecords: OtlpLogRecord[];
    }>;
  }>;
};

export type OtlpFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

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

function safeNonNegInt(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function sanitizeAttrValue(value: string, maxLen = MAX_ATTRIBUTE_LENGTH): string {
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : "unknown";
}

function toNanoString(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function kvString(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: sanitizeAttrValue(value) } };
}

function kvBool(key: string, value: boolean): OtlpKeyValue {
  return { key, value: { boolValue: value } };
}

function kvInt(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

type CounterEntry = {
  attributes: OtlpKeyValue[];
  value: number;
};

type HistogramEntry = {
  attributes: OtlpKeyValue[];
  count: number;
  sum: number;
  bounds: readonly number[];
  buckets: number[];
};

export interface Pwf3OtlpExporterOptions {
  endpoint: string;
  intervalMs?: number;
  timeoutMs?: number;
  instanceId?: string;
  appVersion?: string;
  build?: FederationBuildInfo;
  now?: () => number;
  monotonicNow?: () => number;
  beforeFlush?: () => void;
  fetchImpl?: OtlpFetch;
}

export const FEDERATION_BYTE_ACCOUNTING = "Observed PWF3 data frames and directory deltas before record encryption. Legacy counts encrypted envelopes. Network overhead is excluded.";
type Measurement = {
  attributes?: OtlpKeyValue[];
  name: Operation;
  elapsedMs: number;
  result: Outcome;
  reason?: string;
  endMs: number;
};

type RefreshTrace = {
  pending: Array<{ parent: number; measurement?: Measurement }>;
  writes: Array<{ parent: number; measurement: Measurement }>;
};

type RefreshContext = {
  attributes?: OtlpKeyValue[];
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

function operationAttributes(name: Operation, result: Outcome, reason?: string) {
  return [kvString("operation", name), kvString("result", result),
    ...(reason ? [kvString("trigger", reason)] : [])];
}

/**
 * Zero-dependency OTLP/HTTP JSON exporter for Federation/PWF3 metrics and
 * lifecycle events. Compatible with Aspire Dashboard, Grafana LGTM, and
 * Jaeger v2 over `/v1/metrics` and `/v1/logs`.
 *
 * Strictly bounded cardinality, content-free attributes only, non-blocking
 * flush with exponential backoff when the local collector is offline.
 */
export class Pwf3OtlpExporter {
  private readonly endpoint: string;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly fetchImpl: OtlpFetch;
  private readonly startTimeMs: number;
  private beforeFlush?: () => void;
  private appVersion?: string;
  private build?: FederationBuildInfo;

  private readonly wireBytes = new Map<string, CounterEntry>();
  private readonly peerBytes = new Map<string, CounterEntry>();
  private readonly peerFrames = new Map<string, CounterEntry>();
  private readonly requests = new Map<string, CounterEntry>();
  private readonly queueOperations = new Map<string, CounterEntry>();
  private readonly queueScopes = new Map<string, CounterEntry>();
  private readonly uncompressedBytes = new Map<string, CounterEntry>();
  private readonly frames = new Map<string, CounterEntry>();
  private readonly rpcDuration = new Map<string, HistogramEntry>();
  private readonly rpcErrors = new Map<string, CounterEntry>();
  private readonly subResets = new Map<string, CounterEntry>();
  private readonly refusals = new Map<string, CounterEntry>();
  private readonly activeConnections = new Map<"pwf3" | "legacy", number>([
    ["pwf3", 0],
    ["legacy", 0],
  ]);
  private readonly pendingLogs: OtlpLogRecord[] = [];

  private timer?: ReturnType<typeof setInterval>;
  private stopController = new AbortController();
  private stopped = false;
  private flushing = false;
  private consecutiveFailures = 0;
  private nextAllowedExportAtMono = -Infinity;
  private exportedBatches = 0;
  private failedBatches = 0;
  private lastExportAt?: number;
  private lastErrorAt?: number;
  private lastError?: { kind: FederationOtlpErrorKind; status?: number };
  private revision = 0;
  private exportedRevision = 0;

  constructor(options: Pwf3OtlpExporterOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.intervalMs = Math.max(
      MIN_INTERVAL_MS,
      Math.min(options.intervalMs ?? DEFAULT_INTERVAL_MS, MAX_INTERVAL_MS),
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.appVersion = options.appVersion;
    this.build = sanitizeFederationBuildInfo(options.build);
    this.now = options.now ?? (() => Date.now());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.beforeFlush = options.beforeFlush;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.startTimeMs = this.now();
  }

  setBeforeFlush(hook?: () => void): void {
    this.beforeFlush = hook;
  }

  setResourceIdentity(identity: {
    instanceId?: string;
    appVersion?: string;
    build?: FederationBuildInfo;
  }): void {
    if (identity.appVersion) this.appVersion = identity.appVersion;
    if ("build" in identity) this.build = sanitizeFederationBuildInfo(identity.build);
  }

  private readonly windows = new Map<number, WindowGauges>();
  private readonly live: WindowGauges = { transcripts: 0, items: 0, retained_bytes: 0 };
  private readonly rendererTotals = new Map<keyof RendererBatch, number>();

  renderer(window: number, batch?: RendererBatch): void {
    if (this.stopped) return;
    const previous = this.windows.get(window);
    if (!previous && !batch) return;
    // The latest snapshot replaces only this window. Heartbeat flushes never
    // scan inactive windows, and repeated closes cannot subtract twice.
    const snapshot = previous ?? { transcripts: 0, items: 0, retained_bytes: 0 };
    for (const key of rendererGauges) {
      const value = batch?.[key] ?? 0;
      this.live[key] += value - snapshot[key];
      snapshot[key] = value;
    }
    if (!batch) {
      this.windows.delete(window);
    } else {
      if (!previous) this.windows.set(window, snapshot);
      for (const key of rendererFields) {
        if (key === "transcripts" || key === "items" || key === "retained_bytes") continue;
        this.rendererTotals.set(key, (this.rendererTotals.get(key) ?? 0) + batch[key]);
      }
    }
    this.revision++;
  }

  private readonly operations = new Map<string, HistogramEntry>();
  private readonly spans: object[] = [];
  private detach?: () => void;
  private heartbeat?: ReturnType<typeof setInterval>;
  private stalls = 0;
  private lag = 0;

  private readonly context = new AsyncLocalStorage<RefreshContext>();
  readonly navigationBytes = new WeakMap<object, number>();
  private readonly rows = new Map<string, CounterEntry>();
  private readonly bytes = new Map<string, CounterEntry>();

  /** Resolve or allocate the process-lifetime opaque peer alias for OTLP logs/metrics. */
  peerAlias(id: string): string {
    return peerLabel(id);
  }

  operatorQueue(ownerId: string | undefined, operation: "refresh" | "list" | "listPending", mode: QueueMode, scopes: number): void {
    if (this.stopped) return;
    const owner = ownerId ? peerLabel(ownerId) : "local";
    const key = [owner, operation, mode].join("\0");
    const attrs = () => [kvString("owner", owner), kvString("operation", operation), kvString("mode", mode)];
    this.addCounter(this.queueOperations, key, 1, attrs, () => [], "other");
    this.addCounter(this.queueScopes, key, scopes, attrs, () => [], "other");
    this.revision++;
  }

  async traceRequest(peerId: string, request: FederationRequestEnvelope, route: () => Promise<FederationRouteResult>) {
    if (this.stopped) return route();
    const signal = this.stopController.signal;
    const trace: RefreshTrace = { pending: [], writes: [] };
    const context: RefreshContext = { slot: reserveSpan(trace, -1), trace, closed: false };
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
      const owner = result.status === "relayed" ? peerLabel(result.targetInstanceId) : accepted ? "local" : "unknown";
      const method = requestMethods.has(request.method) ? request.method : "other";
      const mode = requestMode(method, request, result);
      const key = [peer, origin, owner, method, mode, result.status].join("\0");
      context.attributes = this.addCounter(this.requests, key, 1, () => [
        kvString("peer", peer), kvString("origin", origin), kvString("owner", owner),
        kvString("method", method), kvString("mode", mode), kvString("route", result.status),
      ], () => [kvString("route", "other")], "other");
      if (accepted && method === FEDERATION_BACKEND_METHODS.getNavigationQueryPage) {
        // The counter owns its attribute array. Keep query attribution on spans only.
        context.attributes = [...context.attributes, ...navigationSpanAttributes(request, result)];
      }
      if (accepted) outcome = "ok";
      return result;
    } finally {
      context.closed = true;
      if (!signal.aborted) this.recordOperation("federation.request", performance.now() - start, outcome, undefined, context);
      trace.pending.length = trace.writes.length = 0;
    }
  }

  async refresh<T>(name: Refresh, trigger: string | undefined, load: () => Promise<T>, sentAt?: number): Promise<T> {
    if (this.stopped) return load();
    const signal = this.stopController.signal;
    const parent = this.activeContext();
    const trace = parent?.trace ?? { pending: [], writes: [] };
    const slot = reserveSpan(trace, parent?.slot ?? -1);
    const context = { slot, trace, closed: false };
    const start = performance.now();
    const reason = trigger && ["user", "scheduled", "post-turn", "demand", "refresh", "continuation",
      "rebaseline", "pins", "renderer", "owner", "remote"].includes(trigger) ? trigger : "other";
    let outcome: Outcome = "error";
    try {
      const value = await this.context.run(context, load);
      if (signal.aborted) return value;
      outcome = "ok";
      try {
        const record = value as Record<string, unknown> | undefined;
        const page = record && Array.isArray(record.entries) ? record : undefined;
        const rows = Array.isArray(value) ? value : page
          ? [page.modelGroups, page.directories, page.entries].find(Array.isArray)
          : [record?.threads, record?.prs, record?.projects, record?.observations].find(Array.isArray);
        const attrs = () => [kvString("operation", name), kvString("trigger", reason)];
        this.addCounter(this.rows, name + reason, rows?.length ?? 0, attrs, () => [], "other");
        let bytes = page && this.navigationBytes.get(page);
        if (bytes === undefined) {
          bytes = Buffer.byteLength(JSON.stringify(value) ?? "");
          // Remote and window-delta snapshots may not have a local owner measurement.
          if (page) this.navigationBytes.set(page, bytes);
        }
        this.addCounter(this.bytes, name + reason, bytes, attrs, () => [], "other");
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
        trace.pending.length = 0;
        trace.writes.length = 0;
      }
    }
  }

  private activeContext(): RefreshContext | undefined {
    const current = this.context.getStore();
    return current && !current.closed && current.trace.pending.length ? current : undefined;
  }

  recordOperation(name: Operation, elapsedMs: number, result: Outcome, reason?: string,
    current?: RefreshContext, endMs = this.now()): void {
    if (this.stopped) return;
    this.addHistogram(this.operations, OPERATION_DURATION_BOUNDS_MS, name + result + reason, elapsedMs,
      () => operationAttributes(name, result, reason), () => [], "other");
    this.revision++;
    if (this.spans.length >= 512) return;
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
    // Defer random IDs, timestamps and OTLP objects until the root sampling decision.
    if (isRoutine(name, elapsedMs, result) && Math.random() >= 1 / 256
      && !current?.trace.pending.some(({ measurement: child }) =>
        child && !isRoutine(child.name, child.elapsedMs, child.result))) return;
    const traceId = randomBytes(16).toString("hex");
    if (!current) {
      this.appendSpan(traceId, { name, elapsedMs, result, reason, endMs });
      return;
    }
    const ids: string[] = [];
    for (const [slot, child] of current.trace.pending.entries()) {
      if (this.spans.length >= 512) break;
      // Detached work may still be running when this root finishes.
      if (!child.measurement || (slot > 0 && !ids[child.parent])) continue;
      ids[slot] = this.appendSpan(traceId, child.measurement, ids[child.parent]);
    }
    // Give outcomes priority even when the global queue has fewer slots left.
    for (const write of current.trace.writes) {
      if (this.spans.length >= 512) break;
      if (ids[write.parent]) this.appendSpan(traceId, write.measurement, ids[write.parent]);
    }
  }

  private appendSpan(traceId: string, measurement: Measurement, parentSpanId?: string): string {
    const { name, elapsedMs, result, reason, endMs } = measurement;
    const spanId = randomBytes(8).toString("hex");
    const end = BigInt(toNanoString(endMs));
    const duration = BigInt(Math.round(elapsedMs * 1_000_000));
    const attributes = operationAttributes(name, result, reason);
    if (measurement.attributes) attributes.push(...measurement.attributes);
    if (name.startsWith("sqlite.")) attributes.push(kvString("db.system.name", "sqlite"), kvString("db.connection", "writer"));
    this.spans.push({
      traceId, spanId, parentSpanId, name, kind: 1,
      startTimeUnixNano: (end > duration ? end - duration : 0n).toString(),
      endTimeUnixNano: end.toString(),
      attributes,
      status: { code: result === "ok" ? 0 : 2 },
    });
    return spanId;
  }

  start(): void {
    this.stopped = false;
    if (this.stopController.signal.aborted) {
      this.stopController = new AbortController();
    }
    if (this.timer) return;
    this.detach = installRecorder(this);
    let previous = this.monotonicNow();
    this.heartbeat = setInterval(() => {
      const now = this.monotonicNow();
      const lag = Math.max(0, now - previous - 1000);
      previous = now;
      this.lag = Math.max(this.lag, lag);
      if (lag > 2000) {
        this.stalls++;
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
    this.spans.length = 0;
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
    const lane = sanitizeAttrValue(params.lane, 32);
    const frameType = sanitizeAttrValue(params.frameType, 48);
    const wire = safeNonNegInt(params.wireBytes);
    const peer = peerLabel(params.peerId);
    const key = `${peer}\0${params.protocol}\0${params.direction}`;
    const link = () => [kvString("peer", peer), kvString("protocol", params.protocol), kvString("direction", params.direction)];
    this.addCounter(this.peerBytes, key, wire, link, () => [], "other");
    this.addCounter(this.peerFrames, key, 1, link, () => [], "other");
    const uncompressed = params.uncompressedBytes !== undefined
      ? safeNonNegInt(params.uncompressedBytes)
      : wire;

    this.addCounter(
      this.wireBytes,
      `${params.protocol}\0${params.direction}\0${lane}\0${frameType}`,
      wire,
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", lane),
        kvString("frame.type", frameType),
      ],
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", "other"),
        kvString("frame.type", "other"),
      ],
      `other\0${params.protocol}\0${params.direction}\0other\0other`,
    );

    this.addCounter(
      this.uncompressedBytes,
      `${params.protocol}\0${params.direction}\0${lane}`,
      uncompressed,
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", lane),
      ],
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", "other"),
      ],
      `other\0${params.protocol}\0${params.direction}\0other`,
    );

    const compressedFlag = params.compressed === true;
    this.addCounter(
      this.frames,
      `${params.protocol}\0${params.direction}\0${lane}\0${frameType}\0${compressedFlag ? "1" : "0"}`,
      1,
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", lane),
        kvString("frame.type", frameType),
        kvBool("compressed", compressedFlag),
      ],
      () => [
        kvString("protocol", params.protocol),
        kvString("direction", params.direction),
        kvString("lane", "other"),
        kvString("frame.type", "other"),
        kvBool("compressed", compressedFlag),
      ],
      `other\0${params.protocol}\0${params.direction}\0other\0other\0${compressedFlag ? "1" : "0"}`,
    );

    if (params.latencyMs !== undefined && Number.isFinite(params.latencyMs) && params.latencyMs >= 0) {
      const method = sanitizeAttrValue(params.method ?? "other", 64);
      const outcome = params.error ? "error" : "ok";
      this.addHistogram(
        this.rpcDuration, RPC_DURATION_BOUNDS_MS,
        `${method}\0${outcome}`,
        params.latencyMs,
        () => [
          kvString("method", method),
          kvString("outcome", outcome),
        ],
        () => [
          kvString("method", "other"),
          kvString("outcome", outcome),
        ],
        `other\0other\0${outcome}`,
      );
    }

    if (params.frameType === "RPC_ERR" && params.error) {
      const method = sanitizeAttrValue(params.method ?? "other", 64);
      const code = sanitizeAttrValue(params.error, 48);
      this.addCounter(
        this.rpcErrors,
        `${method}\0${code}`,
        1,
        () => [
          kvString("method", method),
          kvString("error.code", code),
        ],
        () => [
          kvString("method", "other"),
          kvString("error.code", "other"),
        ],
        "other\0other\0other",
      );
    }

    if (params.frameType === "SUB_RESET") {
      const code = sanitizeAttrValue(params.error ?? "unknown", 48);
      this.addCounter(
        this.subResets,
        `${params.direction}\0${code}`,
        1,
        () => [
          kvString("direction", params.direction),
          kvString("error.code", code),
        ],
        () => [
          kvString("direction", params.direction),
          kvString("error.code", "other"),
        ],
        `other\0${params.direction}\0other`,
      );
    }

    this.revision += 1;
  }

  recordRefusal(params: { peerId?: string; reason: string; surface?: string }): void {
    const reason = sanitizeAttrValue(params.reason, 64);
    const surface = sanitizeAttrValue(params.surface ?? "federation", 48);
    this.addCounter(
      this.refusals,
      `${reason}\0${surface}`,
      1,
      () => [
        kvString("reason", reason),
        kvString("surface", surface),
      ],
      () => [
        kvString("reason", "other"),
        kvString("surface", "other"),
      ],
      "other\0other\0other",
    );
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

  recordLogEvent(params: {
    severity: "INFO" | "WARN";
    body: string;
    attributes: Record<string, string | number | boolean | undefined>;
  }): void {
    const timestamp = toNanoString(Math.max(this.startTimeMs, this.now()));
    const attrs: OtlpKeyValue[] = [];
    for (const [key, value] of Object.entries(params.attributes).slice(0, 16)) {
      if (value === undefined) continue;
      if (typeof value === "string") attrs.push(kvString(key, value));
      else if (typeof value === "boolean") attrs.push(kvBool(key, value));
      else if (typeof value === "number" && Number.isFinite(value)) attrs.push(kvInt(key, value));
    }
    if (this.pendingLogs.length >= MAX_PENDING_LOGS) {
      this.pendingLogs.shift();
    }
    this.pendingLogs.push({
      timeUnixNano: timestamp,
      observedTimeUnixNano: timestamp,
      severityNumber: params.severity === "WARN" ? 13 : 9,
      severityText: params.severity,
      body: { stringValue: sanitizeAttrValue(params.body, 128) },
      attributes: attrs,
    });
    // Include an initial gauge snapshot with the runtime enable log. Later
    // logs have their own queue and do not invalidate cumulative metrics.
    if (this.revision === 0) this.revision++;
  }

  buildMetricsPayload(nowMs = this.now()): OtlpMetricsPayload {
    const startNano = toNanoString(this.startTimeMs);
    const nowNano = toNanoString(Math.max(this.startTimeMs, nowMs));
    const metrics: OtlpMetric[] = [];

    const pushSum = (name: string, unit: string, map: Map<string, CounterEntry>, description?: string) => {
      if (map.size === 0) return;
      metrics.push({
        name,
        unit,
        ...(description ? { description } : {}),
        sum: {
          aggregationTemporality: 2,
          isMonotonic: true,
          dataPoints: [...map.values()].map((entry) => ({
            attributes: entry.attributes,
            startTimeUnixNano: startNano,
            timeUnixNano: nowNano,
            asInt: String(entry.value),
          })),
        },
      });
    };

    pushSum("pwragent.refresh.rows", "{row}", this.rows);
    pushSum("pwragent.refresh.bytes", "By", this.bytes);
    pushSum("pwragent.federation.wire.bytes", "By", this.wireBytes, FEDERATION_BYTE_ACCOUNTING);
    pushSum("pwragent.federation.peer.wire.bytes", "By", this.peerBytes, FEDERATION_BYTE_ACCOUNTING);
    pushSum("pwragent.federation.peer.frames", "{frame}", this.peerFrames);
    pushSum("pwragent.federation.requests", "{request}", this.requests);
    pushSum("pwragent.operator.queue.operations", "{operation}", this.queueOperations);
    pushSum("pwragent.operator.queue.scopes", "{scope}", this.queueScopes);
    pushSum("pwragent.federation.uncompressed.bytes", "By", this.uncompressedBytes);
    pushSum("pwragent.federation.frames", "{frame}", this.frames);
    pushSum("pwragent.federation.rpc.errors", "{error}", this.rpcErrors);
    pushSum("pwragent.federation.sub_resets", "{reset}", this.subResets);
    pushSum("pwragent.federation.refusals", "{refusal}", this.refusals);

    if (this.detach) {
      const memory = process.memoryUsage();
      const gauge = (name: string, unit: string, value: number) => metrics.push({
        name, unit, gauge: { dataPoints: [{ attributes: [], timeUnixNano: nowNano, asInt: String(Math.round(value)) }] },
      });
      for (const key of rendererGauges) {
        const [suffix, unit] = rendererSignals[key];
        gauge("pwragent.renderer." + suffix, unit, this.live[key]);
      }
      for (const [key, total] of this.rendererTotals) {
        const [suffix, unit] = rendererSignals[key];
        metrics.push({
          name: "pwragent.renderer." + suffix, unit,
          sum: { aggregationTemporality: 2, isMonotonic: true,
            dataPoints: [{
              attributes: [], startTimeUnixNano: startNano, timeUnixNano: nowNano,
              ...(unit === "ms" ? { asDouble: total } : { asInt: String(Math.round(total)) }),
            }] },
        });
      }
      gauge("process.memory.usage", "By", memory.rss);
      gauge("v8js.memory.heap.used", "By", memory.heapUsed);
      gauge("pwragent.event_loop.lag", "ms", this.lag);
      metrics.push({
        name: "pwragent.event_loop.stalls", unit: "{stall}",
        sum: { aggregationTemporality: 2, isMonotonic: true,
          dataPoints: [{ attributes: [], startTimeUnixNano: startNano, timeUnixNano: nowNano, asInt: String(this.stalls) }] },
      });
    }

    for (const [name, values] of [
      ["pwragent.federation.rpc.duration", this.rpcDuration],
      ["pwragent.operation.duration", this.operations],
    ] as const) {
      if (!values.size) continue;
      metrics.push({
        name,
        unit: "ms",
        histogram: {
          aggregationTemporality: 2,
          dataPoints: [...values.values()].map((entry) => ({
            attributes: entry.attributes,
            startTimeUnixNano: startNano,
            timeUnixNano: nowNano,
            count: String(entry.count),
            sum: entry.sum,
            bucketCounts: entry.buckets.map(String),
            explicitBounds: [...entry.bounds],
          })),
        },
      });
    }

    metrics.push({
      name: "pwragent.federation.connections.active",
      unit: "{connection}",
      gauge: {
        dataPoints: (["pwf3", "legacy"] as const).map((protocol) => ({
          attributes: [kvString("protocol", protocol)],
          timeUnixNano: nowNano,
          asInt: String(this.activeConnections.get(protocol) ?? 0),
        })),
      },
    });

    return {
      resourceMetrics: [
        {
          resource: { attributes: this.resourceAttributes() },
          scopeMetrics: [
            {
              scope: { name: "pwragent.federation.pwf3", version: "1.0.0" },
              metrics,
            },
          ],
        },
      ],
    };
  }

  buildLogsPayload(records: OtlpLogRecord[]): OtlpLogsPayload {
    return {
      resourceLogs: [
        {
          resource: { attributes: this.resourceAttributes() },
          scopeLogs: [
            {
              scope: { name: "pwragent.federation.pwf3", version: "1.0.0" },
              logRecords: records,
            },
          ],
        },
      ],
    };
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
    if (!isDirty && this.pendingLogs.length === 0 && this.spans.length === 0) {
      return true;
    }
    this.flushing = true;
    const stopSignal = this.stopController.signal;
    const now = this.now();
    const targetRevision = this.revision;
    const logsToSend = this.pendingLogs.splice(0, MAX_PENDING_LOGS);
    let logsDelivered = logsToSend.length === 0;
    let pendingPeak = 0;
    try {
      if (isDirty) {
        const metricsPayload = this.buildMetricsPayload(now);
        pendingPeak = this.lag;
        this.lag = 0;
        await this.postJson(`${this.endpoint}/v1/metrics`, metricsPayload, stopSignal);
        if (this.stopped || stopSignal.aborted) {
          // A restart keeps this exporter: its logs wait for the next flush.
          this.requeueLogs(logsToSend);
          return false;
        }
        pendingPeak = 0;
        this.exportedRevision = Math.max(this.exportedRevision, targetRevision);
      }
      if (logsToSend.length > 0) {
        const logsPayload = this.buildLogsPayload(logsToSend);
        await this.postJson(`${this.endpoint}/v1/logs`, logsPayload, stopSignal);
        logsDelivered = true;
        if (this.stopped || stopSignal.aborted) {
          return false;
        }
      }
      if (this.spans.length) {
        // Keep the in-flight prefix in the bounded queue until acknowledged.
        // A concurrent recording can only append after this snapshot.
        const spans = this.spans.slice();
        await this.postJson(`${this.endpoint}/v1/traces`, {
          resourceSpans: [{
            resource: { attributes: this.resourceAttributes() },
            scopeSpans: [{ scope: { name: "pwragent" }, spans }],
          }],
        }, stopSignal);
        if (stopSignal.aborted) return false;
        this.spans.splice(0, spans.length);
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
        this.requeueLogs(logsToSend);
      }
      // Heartbeats continue while the POST is in flight. Retain both peaks
      // until metrics succeed, independently of later log or trace failures.
      this.lag = Math.max(this.lag, pendingPeak);
      if (this.stopped || stopSignal.aborted) {
        return false;
      }
      this.lastError = classifyExportError(error);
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

  private requeueLogs(unsent: OtlpLogRecord[]): void {
    const combined = [...unsent, ...this.pendingLogs];
    const excess = combined.length - MAX_PENDING_LOGS;
    this.pendingLogs.length = 0;
    this.pendingLogs.push(...(excess > 0 ? combined.slice(excess) : combined));
  }

  private async postJson(url: string, body: unknown, stopSignal: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), stopSignal]);
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new OtlpHttpError(response.status);
    }
  }

  private resourceAttributes(): OtlpKeyValue[] {
    const attrs: OtlpKeyValue[] = [
      kvString("service.instance.id", processInstanceId ??= randomUUID()),
      kvString("service.name", process.versions.electron ? "pwragent.desktop" : "pwragent.headless"),
    ];
    if (this.appVersion) attrs.push(kvString("service.version", this.appVersion));
    if (this.build) {
      attrs.push(kvString("pwragent.build.kind", this.build.kind));
      if (this.build.kind === "development") {
        if (this.build.commitSha) attrs.push(kvString("pwragent.build.commit", this.build.commitSha));
        if (this.build.detachedHead) attrs.push(kvBool("pwragent.build.detached_head", true));
      }
    }
    return attrs;
  }

  private addCounter(
    map: Map<string, CounterEntry>,
    key: string,
    delta: number,
    buildAttrs: () => OtlpKeyValue[],
    buildOverflowAttrs: () => OtlpKeyValue[],
    overflowKey: string,
  ): OtlpKeyValue[] {
    const targetKey = map.has(key) || map.size < MAX_METRIC_SERIES ? key : overflowKey;
    let entry = map.get(targetKey);
    if (!entry) {
      entry = {
        attributes: targetKey === key ? buildAttrs() : buildOverflowAttrs(),
        value: 0,
      };
      map.set(targetKey, entry);
    }
    entry.value += delta;
    return entry.attributes;
  }

  private addHistogram(
    map: Map<string, HistogramEntry>,
    bounds: readonly number[],
    key: string,
    sample: number,
    buildAttrs: () => OtlpKeyValue[],
    buildOverflowAttrs: () => OtlpKeyValue[],
    overflowKey: string,
  ): void {
    const targetKey = map.has(key) || map.size < MAX_METRIC_SERIES ? key : overflowKey;
    let entry = map.get(targetKey);
    if (!entry) {
      entry = {
        attributes: targetKey === key ? buildAttrs() : buildOverflowAttrs(),
        count: 0,
        sum: 0,
        bounds,
        buckets: new Array<number>(bounds.length + 1).fill(0),
      };
      map.set(targetKey, entry);
    }
    entry.count += 1;
    entry.sum += sample;
    let bucketIndex: number = bounds.length;
    for (let i = 0; i < bounds.length; i += 1) {
      if (sample <= bounds[i]) {
        bucketIndex = i;
        break;
      }
    }
    entry.buckets[bucketIndex] += 1;
  }
}
