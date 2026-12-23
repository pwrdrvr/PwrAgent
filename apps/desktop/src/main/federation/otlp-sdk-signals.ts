import {
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type HrTime,
} from "@opentelemetry/api";
import {
  JsonLogsSerializer,
  JsonTraceSerializer,
  LogsExporterMetricsHelper,
  TraceExporterMetricsHelper,
  type IExportLogsServiceResponse,
  type IExportTraceServiceResponse,
} from "@opentelemetry/otlp-transformer";
import {
  LoggerProvider,
  type LogRecordProcessor,
  type ReadableLogRecord,
  type ReadWriteLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  TracerProvider,
  type ReadableSpan,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Operation, Outcome } from "@pwragent/shared/app-observability";
import type { OtlpKeyValue } from "./otlp-sdk-metrics";
import {
  OtlpSdkJsonSignalExporter,
  sanitizeOtlpAttrValue,
  type DynamicOtlpResource,
  type OtlpFetch,
  type OtlpSignalKind,
} from "./otlp-sdk-transport";

export const MAX_PENDING_LOGS = 64;
export const MAX_PENDING_SPANS = 512;

const textDecoder = new TextDecoder();

export type OtlpLogRecord = {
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

export type SpanMeasurement = {
  attributes?: Record<string, string | number | boolean>;
  name: Operation;
  elapsedMs: number;
  result: Outcome;
  reason?: string;
  endMs: number;
};

function nanosToHrTime(totalNs: bigint): HrTime {
  if (totalNs <= 0n) return [0, 0];
  return [Number(totalNs / 1_000_000_000n), Number(totalNs % 1_000_000_000n)];
}

/**
 * Bounded 64-record SDK LogRecordProcessor whose records are explicitly
 * drained on flush and requeued in arrival order on failure or stop() abort,
 * preserving delivery across Federation restarts.
 */
class BoundedRetryLogRecordProcessor implements LogRecordProcessor {
  private readonly queue: ReadableLogRecord[] = [];

  get pendingCount(): number {
    return this.queue.length;
  }

  onEmit(logRecord: ReadWriteLogRecord): void {
    if (this.queue.length >= MAX_PENDING_LOGS) {
      this.queue.shift();
    }
    this.queue.push(logRecord);
  }

  drainBatch(): ReadableLogRecord[] {
    return this.queue.splice(0, MAX_PENDING_LOGS);
  }

  requeue(unsent: ReadableLogRecord[]): void {
    const combined = [...unsent, ...this.queue];
    const excess = combined.length - MAX_PENDING_LOGS;
    this.queue.length = 0;
    this.queue.push(...(excess > 0 ? combined.slice(excess) : combined));
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {
    this.queue.length = 0;
  }
}

export class OtlpSdkLogPipeline {
  private readonly processor = new BoundedRetryLogRecordProcessor();
  private readonly provider: LoggerProvider;
  private readonly logger: ReturnType<LoggerProvider["getLogger"]>;
  private readonly exporter: OtlpSdkJsonSignalExporter<
    ReadableLogRecord[],
    IExportLogsServiceResponse
  >;

  constructor(options: {
    endpoint: string;
    timeoutMs: number;
    resource: DynamicOtlpResource;
    fetchImpl: OtlpFetch;
    getStopSignal: () => AbortSignal;
    onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
  }) {
    this.provider = new LoggerProvider({
      resource: options.resource,
      processors: [this.processor],
    });
    this.logger = this.provider.getLogger("pwragent.federation.pwf3", "1.0.0");
    this.exporter = new OtlpSdkJsonSignalExporter({
      signal: "logs",
      url: `${options.endpoint}/v1/logs`,
      timeoutMs: options.timeoutMs,
      serializer: JsonLogsSerializer,
      metricsHelper: LogsExporterMetricsHelper,
      fetchImpl: options.fetchImpl,
      getStopSignal: options.getStopSignal,
      onPartialSuccess: options.onPartialSuccess,
    });
  }

  get pendingCount(): number {
    return this.processor.pendingCount;
  }

  emit(params: {
    timestampMs: number;
    severity: "INFO" | "WARN";
    body: string;
    attributes: Record<string, string | number | boolean | undefined>;
  }): void {
    const attrs: Attributes = {};
    for (const [key, value] of Object.entries(params.attributes).slice(0, 16)) {
      if (value === undefined) continue;
      if (typeof value === "string") attrs[key] = sanitizeOtlpAttrValue(value);
      else if (typeof value === "boolean") attrs[key] = value;
      else if (typeof value === "number" && Number.isFinite(value)) attrs[key] = Math.trunc(value);
    }
    const safeMs = Number.isFinite(params.timestampMs) && params.timestampMs > 0
      ? Math.trunc(params.timestampMs)
      : 0;
    const hrTime = nanosToHrTime(BigInt(safeMs) * 1_000_000n);
    this.logger.emit({
      timestamp: hrTime,
      observedTimestamp: hrTime,
      severityNumber: params.severity === "WARN" ? SeverityNumber.WARN : SeverityNumber.INFO,
      severityText: params.severity,
      body: sanitizeOtlpAttrValue(params.body, 128),
      attributes: attrs,
    });
  }

  drainBatch(): ReadableLogRecord[] {
    return this.processor.drainBatch();
  }

  requeue(unsent: ReadableLogRecord[]): void {
    this.processor.requeue(unsent);
  }

  async exportBatch(records: ReadableLogRecord[]): Promise<void> {
    await this.exporter.exportOnce(records);
  }

  buildPayload(records: ReadableLogRecord[]): OtlpLogsPayload {
    const bytes = JsonLogsSerializer.serializeRequest(records);
    if (!bytes) return { resourceLogs: [] };
    return JSON.parse(textDecoder.decode(bytes)) as OtlpLogsPayload;
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([this.provider.shutdown(), this.exporter.shutdown()]);
  }
}

/**
 * Bounded 512-span SDK SpanProcessor that keeps the in-flight prefix queued
 * until acknowledged so a collector outage retries the exact batch without
 * dropping spans or replaying already-accepted metrics.
 */
class BoundedRetrySpanProcessor implements SpanProcessor {
  private readonly queue: ReadableSpan[] = [];

  get pendingCount(): number {
    return this.queue.length;
  }

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    if (this.queue.length < MAX_PENDING_SPANS) {
      this.queue.push(span);
    }
  }

  snapshot(): ReadableSpan[] {
    return this.queue.slice();
  }

  acknowledge(count: number): void {
    this.queue.splice(0, count);
  }

  clear(): void {
    this.queue.length = 0;
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {
    this.queue.length = 0;
  }
}

export class OtlpSdkTracePipeline {
  private readonly processor = new BoundedRetrySpanProcessor();
  private readonly provider: TracerProvider;
  private readonly tracer: ReturnType<TracerProvider["getTracer"]>;
  private readonly exporter: OtlpSdkJsonSignalExporter<
    ReadableSpan[],
    IExportTraceServiceResponse
  >;

  constructor(options: {
    endpoint: string;
    timeoutMs: number;
    resource: DynamicOtlpResource;
    fetchImpl: OtlpFetch;
    getStopSignal: () => AbortSignal;
    onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
  }) {
    this.provider = new TracerProvider({
      resource: options.resource,
      spanProcessors: [this.processor],
    });
    this.tracer = this.provider.getTracer("pwragent");
    this.exporter = new OtlpSdkJsonSignalExporter({
      signal: "traces",
      url: `${options.endpoint}/v1/traces`,
      timeoutMs: options.timeoutMs,
      serializer: JsonTraceSerializer,
      metricsHelper: TraceExporterMetricsHelper,
      fetchImpl: options.fetchImpl,
      getStopSignal: options.getStopSignal,
      onPartialSuccess: options.onPartialSuccess,
    });
  }

  get pendingCount(): number {
    return this.processor.pendingCount;
  }

  /**
   * Materialize a real SDK span only after PwrAgent's tail sampling decision
   * accepts the trace. Preserves sub-millisecond fractional durations via
   * nanosecond HrTime and links parent/child spans through OTel Context.
   */
  emitSpan(measurement: SpanMeasurement, parentContext?: Context): Context {
    const safeEndMs = Number.isFinite(measurement.endMs) && measurement.endMs > 0
      ? Math.trunc(measurement.endMs)
      : 0;
    const endNs = BigInt(safeEndMs) * 1_000_000n;
    const safeElapsedMs = Number.isFinite(measurement.elapsedMs) && measurement.elapsedMs > 0
      ? measurement.elapsedMs
      : 0;
    const elapsedNs = Math.round(safeElapsedMs * 1_000_000);
    const durationNs = Number.isFinite(elapsedNs) ? BigInt(elapsedNs) : endNs;
    const startNs = endNs > durationNs ? endNs - durationNs : 0n;

    const attributes: Attributes = {
      operation: sanitizeOtlpAttrValue(measurement.name),
      result: sanitizeOtlpAttrValue(measurement.result),
    };
    if (measurement.reason) {
      attributes.trigger = sanitizeOtlpAttrValue(measurement.reason);
    }
    if (measurement.attributes) {
      for (const [key, value] of Object.entries(measurement.attributes)) {
        attributes[key] = typeof value === "string" ? sanitizeOtlpAttrValue(value) : value;
      }
    }
    if (measurement.name.startsWith("sqlite.")) {
      attributes["db.system.name"] = "sqlite";
      attributes["db.connection"] = "writer";
    }

    const span = this.tracer.startSpan(
      measurement.name,
      {
        kind: SpanKind.INTERNAL,
        startTime: nanosToHrTime(startNs),
        attributes,
      },
      parentContext ?? ROOT_CONTEXT,
    );
    if (measurement.result !== "ok") {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end(nanosToHrTime(endNs));
    return trace.setSpanContext(ROOT_CONTEXT, span.spanContext());
  }

  snapshot(): ReadableSpan[] {
    return this.processor.snapshot();
  }

  acknowledge(count: number): void {
    this.processor.acknowledge(count);
  }

  clear(): void {
    this.processor.clear();
  }

  async exportBatch(spans: ReadableSpan[]): Promise<void> {
    await this.exporter.exportOnce(spans);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([this.provider.shutdown(), this.exporter.shutdown()]);
  }
}
