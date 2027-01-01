import {
  ValueType,
  type Counter,
  type Gauge,
  type HrTime,
} from "@opentelemetry/api";
import {
  JsonMetricsSerializer,
  MetricsExporterMetricsHelper,
  type IExportMetricsServiceResponse,
} from "@opentelemetry/otlp-transformer";
import {
  AggregationTemporality,
  InstrumentType,
  MeterProvider,
  MetricReader,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import type {
  GithubHostKind,
  GithubPollingTelemetryEvent,
  Operation,
  Outcome,
  QueueMode,
  Refresh,
} from "@pwragent/shared/app-observability";
import type { RendererBatch } from "@pwragent/shared/renderer-metrics";
import {
  OtlpSdkJsonSignalExporter,
  safeNonNegFloat,
  safeNonNegInt,
  sanitizeOtlpAttrValue,
  type OtlpPipelineOptions,
} from "./otlp-sdk-transport";

export const MAX_METRIC_SERIES = 512;

export const FEDERATION_BYTE_ACCOUNTING =
  "Observed PWF3 data frames and directory deltas before record encryption. Legacy counts encrypted envelopes. Network overhead is excluded.";

export const RPC_DURATION_BOUNDS_MS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 15_000, 60_000,
] as const;

// Keep the established RPC buckets. Local operations (especially SQLite)
// frequently finish in microseconds, well below the first RPC boundary.
export const OPERATION_DURATION_BOUNDS_MS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, ...RPC_DURATION_BOUNDS_MS,
] as const;

export const GITHUB_SLOW_MODE_WAIT_BOUNDS_MS = [
  1_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
] as const;

export const GITHUB_SLOW_MODE_DURATION_BOUNDS_MS = [
  1_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000,
] as const;

// Count gauges with unit "1" translate to *_ratio in Prometheus. Describe
// the counted object instead, and leave units out of duration names.
export const rendererGauges = ["transcripts", "items", "retained_bytes"] as const;
export type WindowGauges = Pick<RendererBatch, typeof rendererGauges[number]>;

type RendererCounterKey = Exclude<keyof RendererBatch, typeof rendererGauges[number]>;
const rendererCounterKeys = [
  "commits",
  "paints",
  "long_tasks",
  "commit_ms",
  "paint_ms",
  "long_task_ms",
] as const satisfies readonly RendererCounterKey[];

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

export type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string | number }
  | { doubleValue: number }
  | { boolValue: boolean };

export type OtlpKeyValue = { key: string; value: OtlpAttributeValue };

type OtlpSumDataPoint = {
  attributes: OtlpKeyValue[];
  startTimeUnixNano: string;
  timeUnixNano: string;
} & ({ asInt: string | number; asDouble?: never } | { asDouble: number; asInt?: never });

type OtlpGaugeDataPoint = {
  attributes: OtlpKeyValue[];
  startTimeUnixNano?: string;
  timeUnixNano: string;
  asInt: string | number;
};

type OtlpHistogramDataPoint = {
  attributes: OtlpKeyValue[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  count: string | number;
  sum: number;
  min?: number;
  max?: number;
  bucketCounts: Array<string | number>;
  explicitBounds: number[];
};

export type OtlpMetric =
  | {
      name: string;
      unit: string;
      description?: string;
      sum: { aggregationTemporality: 2; isMonotonic: true; dataPoints: OtlpSumDataPoint[] };
    }
  | {
      name: string;
      unit: string;
      description?: string;
      gauge: { dataPoints: OtlpGaugeDataPoint[] };
    }
  | {
      name: string;
      unit: string;
      description?: string;
      histogram: { aggregationTemporality: 2; dataPoints: OtlpHistogramDataPoint[] };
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

const textDecoder = new TextDecoder();
const OVERFLOW_ATTRIBUTES = Object.freeze({ "otel.metric.overflow": true });

type BoundedRecorder = (value: number, key: string, attrs: Record<string, string | boolean>) => void;

/**
 * Enforces a process-lifetime 512-series ceiling per instrument across all
 * flushes. Upstream `@opentelemetry/sdk-metrics` only bounds cardinality within
 * a single collection interval (`DeltaMetricProcessor`) and merges new keys
 * unboundedly across flushes in `TemporalMetricProcessor`.
 */
class SeriesBounder {
  private readonly seen = new Set<string>();

  bound<T extends Record<string, string | boolean>>(
    key: string,
    attributes: T,
  ): T | typeof OVERFLOW_ATTRIBUTES {
    if (this.seen.has(key)) return attributes;
    if (this.seen.size < MAX_METRIC_SERIES - 1) {
      this.seen.add(key);
      return attributes;
    }
    return OVERFLOW_ATTRIBUTES;
  }
}

function isHrTimeBefore(a: HrTime, b: HrTime): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

function clampMetricDataPoints<
  TMetric extends ResourceMetrics["scopeMetrics"][number]["metrics"][number],
>(metric: TMetric): TMetric {
  if (!metric.dataPoints.some((dp) => isHrTimeBefore(dp.endTime, dp.startTime))) return metric;
  return {
    ...metric,
    dataPoints: metric.dataPoints.map((dp) =>
      isHrTimeBefore(dp.endTime, dp.startTime) ? { ...dp, endTime: dp.startTime } : dp,
    ),
  };
}

function clampDataPointTimestamps(resourceMetrics: ResourceMetrics): ResourceMetrics {
  let changed = false;
  const scopeMetrics = resourceMetrics.scopeMetrics.map((scope) => {
    let scopeChanged = false;
    const metrics = scope.metrics.map((metric) => {
      const next = clampMetricDataPoints(metric);
      if (next !== metric) scopeChanged = true;
      return next;
    });
    if (!scopeChanged) return scope;
    changed = true;
    return { ...scope, metrics };
  });
  return changed ? { ...resourceMetrics, scopeMetrics } : resourceMetrics;
}

/**
 * Pull-on-flush SDK MetricReader with cumulative temporality for sums and
 * histograms, delta temporality for synchronous gauges (so LastValueAggregator
 * never retains stale gauge readings across backward wall-clock/NTP jumps;
 * OTLP gauges carry no temporality field on the wire), and a strict 512-series
 * cardinality cap per instrument. Runs no background timer of its own.
 */
class PullMetricReader extends MetricReader {
  constructor() {
    super({
      aggregationTemporalitySelector: (instrumentType) =>
        instrumentType === InstrumentType.GAUGE
          ? AggregationTemporality.DELTA
          : AggregationTemporality.CUMULATIVE,
      cardinalitySelector: () => MAX_METRIC_SERIES,
    });
  }

  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

export type MetricsSnapshot = {
  started: boolean;
  pwf3Connections: number;
  legacyConnections: number;
  live: WindowGauges;
  lag: number;
  githubSlowModeHosts?: Partial<Record<GithubHostKind, number>>;
};

export class OtlpSdkMetricsPipeline {
  private readonly reader = new PullMetricReader();
  private readonly provider: MeterProvider;
  private readonly exporter: OtlpSdkJsonSignalExporter<
    ResourceMetrics,
    IExportMetricsServiceResponse
  >;

  // Multi-instrument series bounders shared across paired counters
  private readonly refreshBounder = new SeriesBounder();
  private readonly peerBounder = new SeriesBounder();
  private readonly queueBounder = new SeriesBounder();
  private readonly refreshRows: Counter;
  private readonly refreshBytes: Counter;
  private readonly peerWireBytes: Counter;
  private readonly peerFrames: Counter;
  private readonly queueOperations: Counter;
  private readonly queueScopes: Counter;

  // Single-instrument series-bounded counters & histograms
  private readonly wireBytes: BoundedRecorder;
  private readonly requests: BoundedRecorder;
  private readonly uncompressedBytes: BoundedRecorder;
  private readonly frames: BoundedRecorder;
  private readonly rpcErrors: BoundedRecorder;
  private readonly subResets: BoundedRecorder;
  private readonly refusals: BoundedRecorder;
  private readonly rpcDuration: BoundedRecorder;
  private readonly operationDuration: BoundedRecorder;
  private readonly githubPolls: BoundedRecorder;
  private readonly githubSlowModeTransitions: BoundedRecorder;
  private readonly githubSlowModeWait: BoundedRecorder;
  private readonly githubSlowModeDuration: BoundedRecorder;

  // Unbounded scalar counters & gauges
  private readonly rendererCounters: Record<RendererCounterKey, Counter>;
  private readonly rendererLiveGauges: Record<typeof rendererGauges[number], Gauge>;
  private readonly eventLoopStallsCounter: Counter;
  private readonly activeConnectionsGauge: Gauge;
  private readonly githubSlowModeActiveGauge: Gauge;
  private readonly processMemoryUsageGauge: Gauge;
  private readonly v8HeapUsedGauge: Gauge;
  private readonly eventLoopLagGauge: Gauge;
  private collectChain: Promise<unknown> = Promise.resolve();

  constructor(options: OtlpPipelineOptions) {
    this.provider = new MeterProvider({
      resource: options.resource,
      readers: [this.reader],
    });
    this.exporter = new OtlpSdkJsonSignalExporter({
      ...options,
      signal: "metrics",
      serializer: JsonMetricsSerializer,
      metricsHelper: MetricsExporterMetricsHelper,
    });

    const meter = this.provider.getMeter("pwragent.federation.pwf3", "1.0.0");
    const intCounter = (name: string, unit: string, description?: string) =>
      meter.createCounter(name, {
        unit,
        valueType: ValueType.INT,
        ...(description ? { description } : {}),
      });
    const intGauge = (name: string, unit: string) =>
      meter.createGauge(name, { unit, valueType: ValueType.INT });
    const boundedCounter = (name: string, unit: string, description?: string): BoundedRecorder => {
      const counter = intCounter(name, unit, description);
      const bounder = new SeriesBounder();
      return (value, key, attrs) => counter.add(value, bounder.bound(key, attrs));
    };
    const boundedHistogram = (name: string, bounds: readonly number[]): BoundedRecorder => {
      const histogram = meter.createHistogram(name, {
        unit: "ms",
        valueType: ValueType.DOUBLE,
        advice: { explicitBucketBoundaries: [...bounds] },
      });
      const bounder = new SeriesBounder();
      return (value, key, attrs) => histogram.record(value, bounder.bound(key, attrs));
    };

    this.refreshRows = intCounter("pwragent.refresh.rows", "{row}");
    this.refreshBytes = intCounter("pwragent.refresh.bytes", "By");
    this.peerWireBytes = intCounter(
      "pwragent.federation.peer.wire.bytes",
      "By",
      FEDERATION_BYTE_ACCOUNTING,
    );
    this.peerFrames = intCounter("pwragent.federation.peer.frames", "{frame}");
    this.queueOperations = intCounter("pwragent.operator.queue.operations", "{operation}");
    this.queueScopes = intCounter("pwragent.operator.queue.scopes", "{scope}");

    this.wireBytes = boundedCounter(
      "pwragent.federation.wire.bytes",
      "By",
      FEDERATION_BYTE_ACCOUNTING,
    );
    this.requests = boundedCounter("pwragent.federation.requests", "{request}");
    this.uncompressedBytes = boundedCounter("pwragent.federation.uncompressed.bytes", "By");
    this.frames = boundedCounter("pwragent.federation.frames", "{frame}");
    this.rpcErrors = boundedCounter("pwragent.federation.rpc.errors", "{error}");
    this.subResets = boundedCounter("pwragent.federation.sub_resets", "{reset}");
    this.refusals = boundedCounter("pwragent.federation.refusals", "{refusal}");
    this.rpcDuration = boundedHistogram("pwragent.federation.rpc.duration", RPC_DURATION_BOUNDS_MS);
    this.operationDuration = boundedHistogram(
      "pwragent.operation.duration",
      OPERATION_DURATION_BOUNDS_MS,
    );
    this.githubPolls = boundedCounter("pwragent.github.polls", "{poll}");
    this.githubSlowModeTransitions = boundedCounter(
      "pwragent.github.slow_mode.transitions",
      "{transition}",
    );
    this.githubSlowModeWait = boundedHistogram(
      "pwragent.github.slow_mode.wait",
      GITHUB_SLOW_MODE_WAIT_BOUNDS_MS,
    );
    this.githubSlowModeDuration = boundedHistogram(
      "pwragent.github.slow_mode.duration",
      GITHUB_SLOW_MODE_DURATION_BOUNDS_MS,
    );

    this.rendererCounters = Object.fromEntries(
      rendererCounterKeys.map((key) => [
        key,
        meter.createCounter(`pwragent.renderer.${rendererSignals[key][0]}`, {
          unit: rendererSignals[key][1],
          valueType: key.endsWith("_ms") ? ValueType.DOUBLE : ValueType.INT,
        }),
      ]),
    ) as Record<RendererCounterKey, Counter>;
    this.rendererLiveGauges = Object.fromEntries(
      rendererGauges.map((key) => [
        key,
        intGauge(`pwragent.renderer.${rendererSignals[key][0]}`, rendererSignals[key][1]),
      ]),
    ) as Record<typeof rendererGauges[number], Gauge>;

    this.eventLoopStallsCounter = intCounter("pwragent.event_loop.stalls", "{stall}");
    this.activeConnectionsGauge = intGauge("pwragent.federation.connections.active", "{connection}");
    this.githubSlowModeActiveGauge = intGauge("pwragent.github.slow_mode.active", "{host}");
    this.processMemoryUsageGauge = intGauge("process.memory.usage", "By");
    this.v8HeapUsedGauge = intGauge("v8js.memory.heap.used", "By");
    this.eventLoopLagGauge = intGauge("pwragent.event_loop.lag", "ms");
  }

  recordEventLoopStall(delta: number): void {
    this.eventLoopStallsCounter.add(safeNonNegInt(delta));
  }

  addRefresh(operation: Refresh, trigger: string, rows: number, bytes: number): void {
    const attrs = this.refreshBounder.bound(`${operation}\0${trigger}`, { operation, trigger });
    this.refreshRows.add(safeNonNegInt(rows), attrs);
    this.refreshBytes.add(safeNonNegInt(bytes), attrs);
  }

  addOperatorQueue(
    owner: string,
    operation: "refresh" | "list" | "listPending",
    mode: QueueMode,
    scopes: number,
  ): void {
    const attrs = this.queueBounder.bound(`${owner}\0${operation}\0${mode}`, {
      owner,
      operation,
      mode,
    });
    this.queueOperations.add(1, attrs);
    this.queueScopes.add(safeNonNegInt(scopes), attrs);
  }

  addRequest(attrs: {
    peer: string;
    origin: string;
    owner: string;
    method: string;
    mode: string;
    route: string;
  }): void {
    const key = [
      attrs.peer,
      attrs.origin,
      attrs.owner,
      attrs.method,
      attrs.mode,
      attrs.route,
    ].join("\0");
    this.requests(1, key, attrs);
  }

  addRendererBatch(batch: RendererBatch): void {
    for (const key of rendererCounterKeys) {
      this.rendererCounters[key].add(
        key.endsWith("_ms") ? safeNonNegFloat(batch[key]) : safeNonNegInt(batch[key]),
      );
    }
  }

  recordOperationDuration(
    name: Operation,
    elapsedMs: number,
    result: Outcome,
    trigger?: string,
  ): void {
    const safeTrigger = trigger ? sanitizeOtlpAttrValue(trigger) : undefined;
    const attrs: Record<string, string> = safeTrigger
      ? { operation: name, result, trigger: safeTrigger }
      : { operation: name, result };
    const key = safeTrigger ? `${name}\0${result}\0${safeTrigger}` : `${name}\0${result}`;
    this.operationDuration(safeNonNegFloat(elapsedMs), key, attrs);
  }

  recordFrame(params: {
    peer: string;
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
    const { peer, protocol, direction } = params;
    const lane = sanitizeOtlpAttrValue(params.lane, 32);
    const frameType = sanitizeOtlpAttrValue(params.frameType, 48);
    const wire = safeNonNegInt(params.wireBytes);
    const uncompressed = params.uncompressedBytes !== undefined
      ? safeNonNegInt(params.uncompressedBytes)
      : wire;

    const peerAttrs = this.peerBounder.bound(`${peer}\0${protocol}\0${direction}`, {
      peer,
      protocol,
      direction,
    });
    this.peerWireBytes.add(wire, peerAttrs);
    this.peerFrames.add(1, peerAttrs);

    this.wireBytes(wire, `${protocol}\0${direction}\0${lane}\0${frameType}`, {
      protocol,
      direction,
      lane,
      "frame.type": frameType,
    });
    this.uncompressedBytes(uncompressed, `${protocol}\0${direction}\0${lane}`, {
      protocol,
      direction,
      lane,
    });
    const compressed = params.compressed === true;
    this.frames(
      1,
      `${protocol}\0${direction}\0${lane}\0${frameType}\0${compressed ? "1" : "0"}`,
      { protocol, direction, lane, "frame.type": frameType, compressed },
    );

    if (params.latencyMs !== undefined && Number.isFinite(params.latencyMs) && params.latencyMs >= 0) {
      const method = sanitizeOtlpAttrValue(params.method ?? "other", 64);
      const outcome = params.error ? "error" : "ok";
      this.rpcDuration(params.latencyMs, `${method}\0${outcome}`, { method, outcome });
    }
    if (params.frameType === "RPC_ERR" && params.error) {
      const method = sanitizeOtlpAttrValue(params.method ?? "other", 64);
      const code = sanitizeOtlpAttrValue(params.error, 48);
      this.rpcErrors(1, `${method}\0${code}`, { method, "error.code": code });
    }
    if (params.frameType === "SUB_RESET") {
      const code = sanitizeOtlpAttrValue(params.error ?? "unknown", 48);
      this.subResets(1, `${direction}\0${code}`, { direction, "error.code": code });
    }
  }

  recordRefusal(reason: string, surface: string): void {
    this.refusals(1, `${reason}\0${surface}`, { reason, surface });
  }

  recordGithubPolling(event: GithubPollingTelemetryEvent): void {
    const hostKind = event.hostKind;
    if (event.kind === "poll") {
      const attrs: Record<string, string | boolean> = event.failureKind
        ? {
            "host.kind": hostKind,
            operation: event.operation,
            outcome: event.outcome,
            "failure.kind": event.failureKind,
          }
        : {
            "host.kind": hostKind,
            operation: event.operation,
            outcome: event.outcome,
          };
      const key = event.failureKind
        ? `${hostKind}\0${event.operation}\0${event.outcome}\0${event.failureKind}`
        : `${hostKind}\0${event.operation}\0${event.outcome}`;
      this.githubPolls(1, key, attrs);
      return;
    }

    const transitionKey = `${hostKind}\0${event.transition}\0${event.failureKind}`;
    this.githubSlowModeTransitions(1, transitionKey, {
      "host.kind": hostKind,
      transition: event.transition,
      "failure.kind": event.failureKind,
    });
    if (
      (event.transition === "entered" || event.transition === "extended")
      && event.waitMs !== undefined
    ) {
      this.githubSlowModeWait(
        safeNonNegFloat(event.waitMs),
        `${hostKind}\0${event.failureKind}`,
        { "host.kind": hostKind, "failure.kind": event.failureKind },
      );
    }
    if (event.transition === "exited" && event.durationMs !== undefined) {
      this.githubSlowModeDuration(
        safeNonNegFloat(event.durationMs),
        `${hostKind}\0${event.failureKind}`,
        { "host.kind": hostKind, "failure.kind": event.failureKind },
      );
    }
  }

  collectResourceMetrics(snapshot: MetricsSnapshot): Promise<ResourceMetrics> {
    const run = async (): Promise<ResourceMetrics> => {
      this.activeConnectionsGauge.record(snapshot.pwf3Connections, { protocol: "pwf3" });
      this.activeConnectionsGauge.record(snapshot.legacyConnections, { protocol: "legacy" });
      if (snapshot.githubSlowModeHosts) {
        for (const [hostKind, count] of Object.entries(snapshot.githubSlowModeHosts)) {
          if (count !== undefined) {
            this.githubSlowModeActiveGauge.record(safeNonNegInt(count), { "host.kind": hostKind });
          }
        }
      }
      if (snapshot.started) {
        const memory = process.memoryUsage();
        for (const key of rendererGauges) {
          this.rendererLiveGauges[key].record(Math.round(snapshot.live[key]));
        }
        this.processMemoryUsageGauge.record(Math.round(memory.rss));
        this.v8HeapUsedGauge.record(Math.round(memory.heapUsed));
        this.eventLoopLagGauge.record(Math.round(snapshot.lag));
      }
      const { resourceMetrics } = await this.reader.collect();
      return clampDataPointTimestamps(resourceMetrics);
    };
    const next = this.collectChain.then(run, run);
    this.collectChain = next.then(() => undefined, () => undefined);
    return next;
  }

  async collectPayload(snapshot: MetricsSnapshot): Promise<OtlpMetricsPayload> {
    const resourceMetrics = await this.collectResourceMetrics(snapshot);
    const bytes = JsonMetricsSerializer.serializeRequest(resourceMetrics);
    if (!bytes) return { resourceMetrics: [] };
    return JSON.parse(textDecoder.decode(bytes)) as OtlpMetricsPayload;
  }

  exportMetrics(resourceMetrics: ResourceMetrics): Promise<void> {
    return this.exporter.exportOnce(resourceMetrics);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([this.provider.shutdown(), this.exporter.shutdown()]);
  }
}
