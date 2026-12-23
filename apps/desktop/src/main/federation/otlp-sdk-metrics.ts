import {
  ValueType,
  type Counter,
  type Gauge,
  type Histogram,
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
import type { Operation, Outcome, QueueMode, Refresh } from "@pwragent/shared/app-observability";
import { rendererFields, type RendererBatch } from "@pwragent/shared/renderer-metrics";
import {
  OtlpSdkJsonSignalExporter,
  safeNonNegFloat,
  safeNonNegInt,
  sanitizeOtlpAttrValue,
  type DynamicOtlpResource,
  type OtlpFetch,
  type OtlpSignalKind,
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

// Count gauges with unit "1" translate to *_ratio in Prometheus. Describe
// the counted object instead, and leave units out of duration names.
export const rendererGauges = ["transcripts", "items", "retained_bytes"] as const;
export type WindowGauges = Pick<RendererBatch, typeof rendererGauges[number]>;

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

export type OtlpKeyValue = {
  key: string;
  value: OtlpAttributeValue;
};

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
      sum: {
        aggregationTemporality: 2;
        isMonotonic: true;
        dataPoints: OtlpSumDataPoint[];
      };
    }
  | {
      name: string;
      unit: string;
      description?: string;
      gauge: {
        dataPoints: OtlpGaugeDataPoint[];
      };
    }
  | {
      name: string;
      unit: string;
      description?: string;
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

const textDecoder = new TextDecoder();

const OVERFLOW_ATTRIBUTES = Object.freeze({ "otel.metric.overflow": true });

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

function clampMetricDataPoints<TMetric extends ResourceMetrics["scopeMetrics"][number]["metrics"][number]>(
  metric: TMetric,
): TMetric {
  let clamped = false;
  for (const dp of metric.dataPoints) {
    if (isHrTimeBefore(dp.endTime, dp.startTime)) {
      clamped = true;
      break;
    }
  }
  if (!clamped) return metric;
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
};

export class OtlpSdkMetricsPipeline {
  private readonly reader: PullMetricReader;
  private readonly provider: MeterProvider;
  private readonly exporter: OtlpSdkJsonSignalExporter<
    ResourceMetrics,
    IExportMetricsServiceResponse
  >;

  private readonly refreshRows: Counter;
  private readonly refreshBytes: Counter;
  private readonly wireBytes: Counter;
  private readonly peerWireBytes: Counter;
  private readonly peerFrames: Counter;
  private readonly requests: Counter;
  private readonly queueOperations: Counter;
  private readonly queueScopes: Counter;
  private readonly uncompressedBytes: Counter;
  private readonly frames: Counter;
  private readonly rpcErrors: Counter;
  private readonly subResets: Counter;
  private readonly refusals: Counter;

  private readonly rpcDuration: Histogram;
  private readonly operationDuration: Histogram;

  private readonly rendererCounters: Record<
    "commits" | "paints" | "long_tasks" | "commit_ms" | "paint_ms" | "long_task_ms",
    Counter
  >;
  private readonly eventLoopStallsCounter: Counter;
  private readonly activeConnectionsGauge: Gauge;
  private readonly rendererTranscriptsGauge: Gauge;
  private readonly rendererItemsGauge: Gauge;
  private readonly rendererRetainedBytesGauge: Gauge;
  private readonly processMemoryUsageGauge: Gauge;
  private readonly v8HeapUsedGauge: Gauge;
  private readonly eventLoopLagGauge: Gauge;
  private collectChain: Promise<unknown> = Promise.resolve();

  private readonly refreshBounder = new SeriesBounder();
  private readonly wireBytesBounder = new SeriesBounder();
  private readonly peerBounder = new SeriesBounder();
  private readonly requestsBounder = new SeriesBounder();
  private readonly queueBounder = new SeriesBounder();
  private readonly uncompressedBytesBounder = new SeriesBounder();
  private readonly framesBounder = new SeriesBounder();
  private readonly rpcErrorsBounder = new SeriesBounder();
  private readonly subResetsBounder = new SeriesBounder();
  private readonly refusalsBounder = new SeriesBounder();
  private readonly rpcDurationBounder = new SeriesBounder();
  private readonly operationDurationBounder = new SeriesBounder();

  constructor(options: {
    endpoint: string;
    timeoutMs: number;
    resource: DynamicOtlpResource;
    fetchImpl: OtlpFetch;
    getStopSignal: () => AbortSignal;
    onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
  }) {
    this.reader = new PullMetricReader();
    this.provider = new MeterProvider({
      resource: options.resource,
      readers: [this.reader],
    });
    this.exporter = new OtlpSdkJsonSignalExporter({
      signal: "metrics",
      url: `${options.endpoint}/v1/metrics`,
      timeoutMs: options.timeoutMs,
      serializer: JsonMetricsSerializer,
      metricsHelper: MetricsExporterMetricsHelper,
      fetchImpl: options.fetchImpl,
      getStopSignal: options.getStopSignal,
      onPartialSuccess: options.onPartialSuccess,
    });

    const meter = this.provider.getMeter("pwragent.federation.pwf3", "1.0.0");

    this.refreshRows = meter.createCounter("pwragent.refresh.rows", {
      unit: "{row}",
      valueType: ValueType.INT,
    });
    this.refreshBytes = meter.createCounter("pwragent.refresh.bytes", {
      unit: "By",
      valueType: ValueType.INT,
    });
    this.wireBytes = meter.createCounter("pwragent.federation.wire.bytes", {
      unit: "By",
      description: FEDERATION_BYTE_ACCOUNTING,
      valueType: ValueType.INT,
    });
    this.peerWireBytes = meter.createCounter("pwragent.federation.peer.wire.bytes", {
      unit: "By",
      description: FEDERATION_BYTE_ACCOUNTING,
      valueType: ValueType.INT,
    });
    this.peerFrames = meter.createCounter("pwragent.federation.peer.frames", {
      unit: "{frame}",
      valueType: ValueType.INT,
    });
    this.requests = meter.createCounter("pwragent.federation.requests", {
      unit: "{request}",
      valueType: ValueType.INT,
    });
    this.queueOperations = meter.createCounter("pwragent.operator.queue.operations", {
      unit: "{operation}",
      valueType: ValueType.INT,
    });
    this.queueScopes = meter.createCounter("pwragent.operator.queue.scopes", {
      unit: "{scope}",
      valueType: ValueType.INT,
    });
    this.uncompressedBytes = meter.createCounter("pwragent.federation.uncompressed.bytes", {
      unit: "By",
      valueType: ValueType.INT,
    });
    this.frames = meter.createCounter("pwragent.federation.frames", {
      unit: "{frame}",
      valueType: ValueType.INT,
    });
    this.rpcErrors = meter.createCounter("pwragent.federation.rpc.errors", {
      unit: "{error}",
      valueType: ValueType.INT,
    });
    this.subResets = meter.createCounter("pwragent.federation.sub_resets", {
      unit: "{reset}",
      valueType: ValueType.INT,
    });
    this.refusals = meter.createCounter("pwragent.federation.refusals", {
      unit: "{refusal}",
      valueType: ValueType.INT,
    });

    this.rpcDuration = meter.createHistogram("pwragent.federation.rpc.duration", {
      unit: "ms",
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: [...RPC_DURATION_BOUNDS_MS] },
    });
    this.operationDuration = meter.createHistogram("pwragent.operation.duration", {
      unit: "ms",
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: [...OPERATION_DURATION_BOUNDS_MS] },
    });

    this.rendererCounters = {
      commits: meter.createCounter(`pwragent.renderer.${rendererSignals.commits[0]}`, {
        unit: rendererSignals.commits[1],
        valueType: ValueType.INT,
      }),
      paints: meter.createCounter(`pwragent.renderer.${rendererSignals.paints[0]}`, {
        unit: rendererSignals.paints[1],
        valueType: ValueType.INT,
      }),
      long_tasks: meter.createCounter(`pwragent.renderer.${rendererSignals.long_tasks[0]}`, {
        unit: rendererSignals.long_tasks[1],
        valueType: ValueType.INT,
      }),
      commit_ms: meter.createCounter(`pwragent.renderer.${rendererSignals.commit_ms[0]}`, {
        unit: rendererSignals.commit_ms[1],
        valueType: ValueType.DOUBLE,
      }),
      paint_ms: meter.createCounter(`pwragent.renderer.${rendererSignals.paint_ms[0]}`, {
        unit: rendererSignals.paint_ms[1],
        valueType: ValueType.DOUBLE,
      }),
      long_task_ms: meter.createCounter(`pwragent.renderer.${rendererSignals.long_task_ms[0]}`, {
        unit: rendererSignals.long_task_ms[1],
        valueType: ValueType.DOUBLE,
      }),
    };

    this.eventLoopStallsCounter = meter.createCounter("pwragent.event_loop.stalls", {
      unit: "{stall}",
      valueType: ValueType.INT,
    });
    this.activeConnectionsGauge = meter.createGauge(
      "pwragent.federation.connections.active",
      { unit: "{connection}", valueType: ValueType.INT },
    );
    this.rendererTranscriptsGauge = meter.createGauge(
      `pwragent.renderer.${rendererSignals.transcripts[0]}`,
      { unit: rendererSignals.transcripts[1], valueType: ValueType.INT },
    );
    this.rendererItemsGauge = meter.createGauge(
      `pwragent.renderer.${rendererSignals.items[0]}`,
      { unit: rendererSignals.items[1], valueType: ValueType.INT },
    );
    this.rendererRetainedBytesGauge = meter.createGauge(
      `pwragent.renderer.${rendererSignals.retained_bytes[0]}`,
      { unit: rendererSignals.retained_bytes[1], valueType: ValueType.INT },
    );
    this.processMemoryUsageGauge = meter.createGauge("process.memory.usage", {
      unit: "By",
      valueType: ValueType.INT,
    });
    this.v8HeapUsedGauge = meter.createGauge("v8js.memory.heap.used", {
      unit: "By",
      valueType: ValueType.INT,
    });
    this.eventLoopLagGauge = meter.createGauge("pwragent.event_loop.lag", {
      unit: "ms",
      valueType: ValueType.INT,
    });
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
    this.requests.add(1, this.requestsBounder.bound(key, attrs));
  }

  addRendererBatch(batch: RendererBatch): void {
    for (const key of rendererFields) {
      if (key === "transcripts" || key === "items" || key === "retained_bytes") continue;
      const value = key === "commit_ms" || key === "paint_ms" || key === "long_task_ms"
        ? safeNonNegFloat(batch[key])
        : safeNonNegInt(batch[key]);
      this.rendererCounters[key].add(value);
    }
  }

  recordOperationDuration(
    name: Operation,
    elapsedMs: number,
    result: Outcome,
    trigger?: string,
  ): void {
    const safeElapsed = safeNonNegFloat(elapsedMs);
    const safeTrigger = trigger ? sanitizeOtlpAttrValue(trigger) : undefined;
    const attrs: Record<string, string> = safeTrigger
      ? { operation: name, result, trigger: safeTrigger }
      : { operation: name, result };
    const key = safeTrigger ? `${name}\0${result}\0${safeTrigger}` : `${name}\0${result}`;
    this.operationDuration.record(safeElapsed, this.operationDurationBounder.bound(key, attrs));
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
    const lane = sanitizeOtlpAttrValue(params.lane, 32);
    const frameType = sanitizeOtlpAttrValue(params.frameType, 48);
    const wire = safeNonNegInt(params.wireBytes);
    const uncompressed = params.uncompressedBytes !== undefined
      ? safeNonNegInt(params.uncompressedBytes)
      : wire;

    const peerAttrs = this.peerBounder.bound(
      `${params.peer}\0${params.protocol}\0${params.direction}`,
      {
        peer: params.peer,
        protocol: params.protocol,
        direction: params.direction,
      },
    );
    this.peerWireBytes.add(wire, peerAttrs);
    this.peerFrames.add(1, peerAttrs);

    this.wireBytes.add(
      wire,
      this.wireBytesBounder.bound(
        `${params.protocol}\0${params.direction}\0${lane}\0${frameType}`,
        {
          protocol: params.protocol,
          direction: params.direction,
          lane,
          "frame.type": frameType,
        },
      ),
    );
    this.uncompressedBytes.add(
      uncompressed,
      this.uncompressedBytesBounder.bound(
        `${params.protocol}\0${params.direction}\0${lane}`,
        {
          protocol: params.protocol,
          direction: params.direction,
          lane,
        },
      ),
    );
    const compressed = params.compressed === true;
    this.frames.add(
      1,
      this.framesBounder.bound(
        `${params.protocol}\0${params.direction}\0${lane}\0${frameType}\0${compressed ? "1" : "0"}`,
        {
          protocol: params.protocol,
          direction: params.direction,
          lane,
          "frame.type": frameType,
          compressed,
        },
      ),
    );

    if (params.latencyMs !== undefined && Number.isFinite(params.latencyMs) && params.latencyMs >= 0) {
      const method = sanitizeOtlpAttrValue(params.method ?? "other", 64);
      const outcome = params.error ? "error" : "ok";
      this.rpcDuration.record(
        params.latencyMs,
        this.rpcDurationBounder.bound(`${method}\0${outcome}`, { method, outcome }),
      );
    }

    if (params.frameType === "RPC_ERR" && params.error) {
      const method = sanitizeOtlpAttrValue(params.method ?? "other", 64);
      const code = sanitizeOtlpAttrValue(params.error, 48);
      this.rpcErrors.add(
        1,
        this.rpcErrorsBounder.bound(`${method}\0${code}`, { method, "error.code": code }),
      );
    }

    if (params.frameType === "SUB_RESET") {
      const code = sanitizeOtlpAttrValue(params.error ?? "unknown", 48);
      this.subResets.add(
        1,
        this.subResetsBounder.bound(`${params.direction}\0${code}`, {
          direction: params.direction,
          "error.code": code,
        }),
      );
    }
  }

  recordRefusal(reason: string, surface: string): void {
    this.refusals.add(
      1,
      this.refusalsBounder.bound(`${reason}\0${surface}`, { reason, surface }),
    );
  }

  collectResourceMetrics(snapshot: MetricsSnapshot): Promise<ResourceMetrics> {
    const run = async (): Promise<ResourceMetrics> => {
      this.activeConnectionsGauge.record(snapshot.pwf3Connections, { protocol: "pwf3" });
      this.activeConnectionsGauge.record(snapshot.legacyConnections, { protocol: "legacy" });
      if (snapshot.started) {
        const memory = process.memoryUsage();
        this.rendererTranscriptsGauge.record(Math.round(snapshot.live.transcripts));
        this.rendererItemsGauge.record(Math.round(snapshot.live.items));
        this.rendererRetainedBytesGauge.record(Math.round(snapshot.live.retained_bytes));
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

  async exportMetrics(resourceMetrics: ResourceMetrics): Promise<void> {
    await this.exporter.exportOnce(resourceMetrics);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([this.provider.shutdown(), this.exporter.shutdown()]);
  }
}
