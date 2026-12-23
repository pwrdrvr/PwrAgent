import type { Attributes } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  CompressionAlgorithm,
  createOtlpNetworkExportDelegate,
  ExporterMetrics,
  OTLPExporterBase,
  OTLPExporterError,
  type ExportResponse,
  type IExporterTransport,
} from "@opentelemetry/otlp-exporter-base";
import type {
  IExportLogsServiceResponse,
  IExportMetricsServiceResponse,
  IExportTraceServiceResponse,
  IExporterMetricsHelper,
  ISerializer,
} from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes, type Resource } from "@opentelemetry/resources";
import { randomUUID } from "node:crypto";
import {
  sanitizeFederationBuildInfo,
  type FederationBuildInfo,
} from "@pwragent/shared/contracts/federation";
import type { FederationOtlpErrorKind } from "@pwragent/shared/contracts/federation-tools";

const MAX_ATTRIBUTE_LENGTH = 128;
const MAX_RESPONSE_BODY_CHARS = 65_536;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

let processInstanceId: string | undefined;

export type OtlpSignalKind = "metrics" | "logs" | "traces";

export type OtlpFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text?: () => Promise<string> }>;

export function sanitizeOtlpAttrValue(value: string, maxLen = MAX_ATTRIBUTE_LENGTH): string {
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : "unknown";
}

export function safeNonNegInt(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

export function safeNonNegFloat(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function sameBuildInfo(
  a: FederationBuildInfo | undefined,
  b: FederationBuildInfo | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "development" && b.kind === "development") {
    return a.commitSha === b.commitSha && Boolean(a.detachedHead) === Boolean(b.detachedHead);
  }
  return true;
}

/** A content-free failure category: never the error message or URL. */
export function classifyOtlpExportError(
  error: unknown,
): { kind: FederationOtlpErrorKind; status?: number } {
  if (error instanceof OTLPExporterError && typeof error.code === "number") {
    return { kind: "rejected", status: error.code };
  }
  const name = error instanceof Error || error instanceof DOMException ? error.name : undefined;
  return { kind: name === "TimeoutError" ? "timeout" : "unreachable" };
}

/**
 * Process-scoped OTLP Resource whose optional version/build fields can be
 * populated after startup without recreating SDK providers or resetting
 * cumulative counters. Never reads OTEL_RESOURCE_ATTRIBUTES or emits SDK tags.
 */
export class DynamicOtlpResource implements Resource {
  private appVersion?: string;
  private build?: FederationBuildInfo;
  private current: Resource;

  constructor(identity?: { appVersion?: string; build?: FederationBuildInfo }) {
    this.appVersion = identity?.appVersion;
    this.build = sanitizeFederationBuildInfo(identity?.build);
    this.current = this.buildResource();
  }

  setIdentity(identity: { appVersion?: string; build?: FederationBuildInfo }): void {
    let changed = false;
    if (identity.appVersion && identity.appVersion !== this.appVersion) {
      this.appVersion = identity.appVersion;
      changed = true;
    }
    if ("build" in identity) {
      const nextBuild = sanitizeFederationBuildInfo(identity.build);
      if (!sameBuildInfo(this.build, nextBuild)) {
        this.build = nextBuild;
        changed = true;
      }
    }
    if (changed) {
      this.current = this.buildResource();
    }
  }

  get asyncAttributesPending(): boolean {
    return false;
  }

  get attributes(): Attributes {
    return this.current.attributes;
  }

  get schemaUrl(): string | undefined {
    return this.current.schemaUrl;
  }

  waitForAsyncAttributes(): Promise<void> {
    return Promise.resolve();
  }

  merge(other: Resource | null): Resource {
    return this.current.merge(other);
  }

  getRawAttributes() {
    return this.current.getRawAttributes();
  }

  private buildResource(): Resource {
    const attrs: Record<string, string | boolean> = {
      "service.instance.id": processInstanceId ??= randomUUID(),
      "service.name": process.versions.electron ? "pwragent.desktop" : "pwragent.headless",
    };
    if (this.appVersion) {
      attrs["service.version"] = sanitizeOtlpAttrValue(this.appVersion);
    }
    if (this.build) {
      attrs["pwragent.build.kind"] = sanitizeOtlpAttrValue(this.build.kind);
      if (this.build.kind === "development") {
        if (this.build.commitSha) {
          attrs["pwragent.build.commit"] = sanitizeOtlpAttrValue(this.build.commitSha);
        }
        if (this.build.detachedHead) {
          attrs["pwragent.build.detached_head"] = true;
        }
      }
    }
    return resourceFromAttributes(attrs);
  }
}

function parseRejectedCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

export function extractPartialRejectedCount(
  signal: OtlpSignalKind,
  response: unknown,
): number {
  if (!response || typeof response !== "object") return 0;
  const partial = (response as { partialSuccess?: Record<string, unknown> }).partialSuccess;
  if (!partial || typeof partial !== "object") return 0;
  if (signal === "metrics") return parseRejectedCount(partial.rejectedDataPoints);
  if (signal === "traces") return parseRejectedCount(partial.rejectedSpans);
  return parseRejectedCount(partial.rejectedLogRecords);
}

/**
 * OTLP/HTTP JSON transport backed by PwrAgent's validated endpoint and
 * injectable fetch seam. Ignores OTEL_* and proxy environment overrides,
 * preserves exact HTTP status codes on failure, aborts immediately on stop(),
 * and inspects bounded 2xx responses for OTLP partialSuccess rejections.
 */
class FetchOtlpTransport<TResponse> implements IExporterTransport {
  constructor(
    private readonly options: {
      signal: OtlpSignalKind;
      url: string;
      fetchImpl: OtlpFetch;
      getStopSignal: () => AbortSignal;
      deserializeResponse: (data: Uint8Array) => TResponse;
      onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
    },
  ) {}

  async send(data: Uint8Array, timeoutMillis: number): Promise<ExportResponse> {
    const stopSignal = this.options.getStopSignal();
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMillis), stopSignal]);
    try {
      const response = await this.options.fetchImpl(this.options.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: textDecoder.decode(data),
        signal,
      });
      if (!response.ok) {
        return {
          status: "failure",
          error: new OTLPExporterError(`OTLP export HTTP ${response.status}`, response.status),
        };
      }
      if (typeof response.text === "function") {
        try {
          const text = await response.text();
          if (text.length > 0 && text.length <= MAX_RESPONSE_BODY_CHARS) {
            const responseBytes = textEncoder.encode(text);
            const parsed = this.options.deserializeResponse(responseBytes);
            const rejected = extractPartialRejectedCount(this.options.signal, parsed);
            if (rejected > 0) {
              this.options.onPartialSuccess?.(this.options.signal, rejected);
            }
          }
        } catch {
          // Malformed 2xx response bodies must not turn an accepted export into a retry loop.
        }
      }
      // Omit `data` so OTLPExportDelegate does not re-parse the response or
      // forward raw collector partialSuccess.errorMessage strings to diag.warn.
      return { status: "success" };
    } catch (error) {
      return {
        status: "failure",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  shutdown(): void {
    // In-flight requests are aborted through the exporter's stop AbortController.
  }
}

export class OtlpSdkJsonSignalExporter<
  TExportItem,
  TResponse extends
    | IExportMetricsServiceResponse
    | IExportTraceServiceResponse
    | IExportLogsServiceResponse,
> extends OTLPExporterBase<TExportItem> {
  constructor(options: {
    signal: OtlpSignalKind;
    url: string;
    timeoutMs: number;
    serializer: ISerializer<TExportItem, TResponse>;
    metricsHelper: IExporterMetricsHelper<TExportItem>;
    fetchImpl: OtlpFetch;
    getStopSignal: () => AbortSignal;
    onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
  }) {
    const componentType = `otlp_http_json_${options.signal}_exporter`;
    const metrics = new ExporterMetrics({
      componentType,
      metricsHelper: options.metricsHelper,
      url: options.url,
      meterProvider: undefined,
      responseAttributesFromError: (error) => {
        if (!error) return { "http.response.status_code": 200 };
        if (error instanceof OTLPExporterError && typeof error.code === "number") {
          return { "http.response.status_code": error.code };
        }
        return {};
      },
    });
    const transport = new FetchOtlpTransport({
      signal: options.signal,
      url: options.url,
      fetchImpl: options.fetchImpl,
      getStopSignal: options.getStopSignal,
      deserializeResponse: (bytes) => options.serializer.deserializeResponse(bytes),
      onPartialSuccess: options.onPartialSuccess,
    });
    const delegate = createOtlpNetworkExportDelegate(
      {
        timeoutMillis: options.timeoutMs,
        concurrencyLimit: 1,
        compression: CompressionAlgorithm.NONE,
      },
      options.serializer,
      metrics,
      transport,
    );
    super(delegate);
  }

  exportOnce(items: TExportItem): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.export(items, (result) => {
        if (result.code === ExportResultCode.SUCCESS) {
          resolve();
        } else {
          reject(result.error ?? new OTLPExporterError("OTLP export failed"));
        }
      });
    });
  }
}
