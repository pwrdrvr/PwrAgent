import type { Attributes } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  CompressionAlgorithm,
  createOtlpNetworkExportDelegate,
  ExporterMetrics,
  OTLPExporterBase,
  OTLPExporterError,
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
import { randomBytes } from "node:crypto";
import os from "node:os";
import {
  sanitizeFederationBuildInfo,
  type FederationBuildInfo,
} from "@pwragent/shared/contracts/federation";
import type { FederationOtlpErrorKind } from "@pwragent/shared/contracts/federation-tools";
import { resolveActiveProfileName } from "../profile";

const MAX_ATTRIBUTE_LENGTH = 128;
const MAX_IDENTITY_SEGMENT_LENGTH = 32;
const MAX_RESPONSE_BODY_CHARS = 65_536;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const PARTIAL_REJECTED_FIELD: Record<OtlpSignalKind, string> = {
  metrics: "rejectedDataPoints",
  traces: "rejectedSpans",
  logs: "rejectedLogRecords",
};

let processRunId: string | undefined;

function getProcessRunId(): string {
  return (processRunId ??= randomBytes(4).toString("hex"));
}

function safeActiveProfileName(): string {
  try {
    return sanitizeProfileSegment(resolveActiveProfileName());
  } catch {
    return "default";
  }
}

export function sanitizeOptionalAttrValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim();
  return cleaned.length > 0 ? cleaned.slice(0, MAX_ATTRIBUTE_LENGTH) : undefined;
}

function sanitizeSlugSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_IDENTITY_SEGMENT_LENGTH)
    .replace(/-+$/g, "");
}

export function sanitizeOptionalProfileSegment(profileName: string | undefined): string | undefined {
  const cleaned = sanitizeOptionalAttrValue(profileName);
  if (!cleaned) return undefined;
  return sanitizeSlugSegment(cleaned) || undefined;
}

export function shortHostSegment(hostName: string | undefined): string {
  const cleaned = sanitizeOptionalAttrValue(hostName);
  if (!cleaned) return "host";
  if (IPV4_PATTERN.test(cleaned)) {
    return sanitizeSlugSegment(cleaned.replaceAll(".", "-")) || "host";
  }
  for (const part of cleaned.split(".")) {
    const slug = sanitizeSlugSegment(part);
    if (slug) return slug;
  }
  return "host";
}

export function sanitizeProfileSegment(profileName: string | undefined): string {
  return sanitizeOptionalProfileSegment(profileName) ?? "default";
}

export function formatOtlpServiceInstanceId(params: {
  hostName?: string;
  profileName?: string;
  runId?: string;
}): string {
  const host = shortHostSegment(params.hostName);
  const profile = sanitizeProfileSegment(params.profileName);
  const rawRunId = params.runId?.trim().toLowerCase();
  const runId = rawRunId && /^[a-f0-9]{8}$/.test(rawRunId) ? rawRunId : getProcessRunId();
  return `${host}:${profile}:${runId}`;
}

export type OtlpResourceIdentity = {
  appVersion?: string;
  build?: FederationBuildInfo;
  hostName?: string;
  profileName?: string;
};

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

export type OtlpPipelineOptions = {
  endpoint: string;
  timeoutMs: number;
  resource: DynamicOtlpResource;
  fetchImpl: OtlpFetch;
  getStopSignal: () => AbortSignal;
  onPartialSuccess?: (signal: OtlpSignalKind, rejectedCount: number) => void;
};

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
  return a.kind !== "development"
    || (a.commitSha === b.commitSha && Boolean(a.detachedHead) === Boolean(b.detachedHead));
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
 * Process-scoped OTLP Resource whose optional version/build/host/profile fields
 * can be populated after startup without recreating SDK providers or resetting
 * cumulative counters. Never reads OTEL_RESOURCE_ATTRIBUTES or emits SDK tags.
 */
export class DynamicOtlpResource implements Resource {
  private appVersion?: string;
  private build?: FederationBuildInfo;
  private hostName?: string;
  private profileName: string;
  private current: Resource;

  constructor(identity?: OtlpResourceIdentity) {
    this.appVersion = sanitizeOptionalAttrValue(identity?.appVersion);
    this.build = sanitizeFederationBuildInfo(identity?.build);
    this.hostName = sanitizeOptionalAttrValue(identity?.hostName) ?? sanitizeOptionalAttrValue(os.hostname());
    this.profileName = sanitizeOptionalProfileSegment(identity?.profileName) ?? safeActiveProfileName();
    this.current = this.buildResource();
  }

  setIdentity(identity: OtlpResourceIdentity): void {
    let changed = false;
    if (identity.appVersion !== undefined) {
      const nextVersion = sanitizeOptionalAttrValue(identity.appVersion);
      if (nextVersion && nextVersion !== this.appVersion) {
        this.appVersion = nextVersion;
        changed = true;
      }
    }
    if (identity.build !== undefined) {
      const nextBuild = sanitizeFederationBuildInfo(identity.build);
      if (nextBuild && !sameBuildInfo(this.build, nextBuild)) {
        this.build = nextBuild;
        changed = true;
      }
    }
    if (identity.hostName !== undefined) {
      const nextHost = sanitizeOptionalAttrValue(identity.hostName);
      if (nextHost && nextHost !== this.hostName) {
        this.hostName = nextHost;
        changed = true;
      }
    }
    if (identity.profileName !== undefined) {
      const nextProfile = sanitizeOptionalProfileSegment(identity.profileName);
      if (nextProfile && nextProfile !== this.profileName) {
        this.profileName = nextProfile;
        changed = true;
      }
    }
    if (changed) this.current = this.buildResource();
  }

  get asyncAttributesPending(): boolean { return false; }
  get attributes(): Attributes { return this.current.attributes; }
  get schemaUrl(): string | undefined { return this.current.schemaUrl; }
  waitForAsyncAttributes(): Promise<void> { return Promise.resolve(); }
  merge(other: Resource | null): Resource { return this.current.merge(other); }
  getRawAttributes() { return this.current.getRawAttributes(); }

  private buildResource(): Resource {
    const attrs: Record<string, string | boolean> = {
      "service.instance.id": formatOtlpServiceInstanceId({
        hostName: this.hostName,
        profileName: this.profileName,
      }),
      "service.name": process.versions.electron ? "pwragent.desktop" : "pwragent.headless",
      "pwragent.profile": this.profileName,
      "process.runtime.name": "nodejs",
      "process.runtime.version": process.versions.node,
      "process.runtime.description": process.versions.electron
        ? `Electron ${process.versions.electron}`
        : "Node.js",
    };
    if (this.hostName) attrs["host.name"] = this.hostName;
    if (this.appVersion) attrs["service.version"] = this.appVersion;
    if (this.build) {
      attrs["pwragent.build.kind"] = sanitizeOtlpAttrValue(this.build.kind);
      attrs["deployment.environment.name"] =
        this.build.kind === "development" ? "development" : "production";
      if (this.build.kind === "development") {
        if (this.build.commitSha) {
          attrs["pwragent.build.commit"] = sanitizeOtlpAttrValue(this.build.commitSha);
        }
        if (this.build.detachedHead) attrs["pwragent.build.detached_head"] = true;
      }
    }
    return resourceFromAttributes(attrs);
  }
}

function extractPartialRejectedCount(signal: OtlpSignalKind, response: unknown): number {
  if (!response || typeof response !== "object") return 0;
  const partial = (response as { partialSuccess?: Record<string, unknown> }).partialSuccess;
  if (!partial || typeof partial !== "object") return 0;
  const raw = partial[PARTIAL_REJECTED_FIELD[signal]];
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/**
 * OTLP/HTTP JSON exporter backed by PwrAgent's validated endpoint and
 * injectable fetch seam. Ignores OTEL_* and proxy environment overrides,
 * preserves exact HTTP status codes on failure, aborts immediately on stop(),
 * and inspects bounded 2xx responses for OTLP partialSuccess rejections.
 */
export class OtlpSdkJsonSignalExporter<
  TExportItem,
  TResponse extends
    | IExportMetricsServiceResponse
    | IExportTraceServiceResponse
    | IExportLogsServiceResponse,
> extends OTLPExporterBase<TExportItem> {
  constructor(
    options: OtlpPipelineOptions & {
      signal: OtlpSignalKind;
      serializer: ISerializer<TExportItem, TResponse>;
      metricsHelper: IExporterMetricsHelper<TExportItem>;
    },
  ) {
    const url = `${options.endpoint}/v1/${options.signal}`;
    const metrics = new ExporterMetrics({
      componentType: `otlp_http_json_${options.signal}_exporter`,
      metricsHelper: options.metricsHelper,
      url,
      meterProvider: undefined,
      responseAttributesFromError: (error) => {
        if (!error) return { "http.response.status_code": 200 };
        if (error instanceof OTLPExporterError && typeof error.code === "number") {
          return { "http.response.status_code": error.code };
        }
        return {};
      },
    });
    const transport: IExporterTransport = {
      async send(data, timeoutMillis) {
        const signal = AbortSignal.any([
          AbortSignal.timeout(timeoutMillis),
          options.getStopSignal(),
        ]);
        try {
          const response = await options.fetchImpl(url, {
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
                const parsed = options.serializer.deserializeResponse(textEncoder.encode(text));
                const rejected = extractPartialRejectedCount(options.signal, parsed);
                if (rejected > 0) options.onPartialSuccess?.(options.signal, rejected);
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
      },
      shutdown() {
        // In-flight requests are aborted through the exporter's stop AbortController.
      },
    };
    super(
      createOtlpNetworkExportDelegate(
        {
          timeoutMillis: options.timeoutMs,
          concurrencyLimit: 1,
          compression: CompressionAlgorithm.NONE,
        },
        options.serializer,
        metrics,
        transport,
      ),
    );
  }

  exportOnce(items: TExportItem): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.export(items, (result) => {
        if (result.code === ExportResultCode.SUCCESS) resolve();
        else reject(result.error ?? new OTLPExporterError("OTLP export failed"));
      });
    });
  }
}
