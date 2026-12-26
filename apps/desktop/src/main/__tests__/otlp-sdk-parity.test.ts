import { diag } from "@opentelemetry/api";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BYTE_ACCOUNTING,
  Pwf3OtlpExporter,
  type OtlpLogsPayload,
  type OtlpMetricsPayload,
} from "../federation/pwf3-otlp-exporter";
import {
  OPERATION_DURATION_BOUNDS_MS,
  RPC_DURATION_BOUNDS_MS,
} from "../federation/otlp-sdk-metrics";

const endpoint = "http://127.0.0.1:4318";

const grafanaDashboard = JSON.parse(
  readFileSync(new URL("../../../../../docs/pwragent-grafana.json", import.meta.url), "utf8"),
) as {
  templating: { list: Array<{ name: string; query: string }> };
  panels: Array<{ id: number; title: string; targets: Array<{ expr: string }> }>;
};

/**
 * Translate an OTLP metric name + unit + kind to the Prometheus metric name
 * produced by Grafana LGTM's OpenTelemetry Collector Prometheus exporter.
 */
function otlpToPrometheusName(metric: {
  name: string;
  unit: string;
  sum?: { isMonotonic: boolean };
  histogram?: unknown;
  gauge?: unknown;
}): string {
  const base = metric.name.replaceAll(".", "_");
  const unitSuffix = metric.unit === "By"
    ? (base.endsWith("_bytes") ? "" : "_bytes")
    : metric.unit === "ms"
      ? "_milliseconds"
      : "";
  const typeSuffix = metric.sum?.isMonotonic ? "_total" : "";
  return `${base}${unitSuffix}${typeSuffix}`;
}

describe("OpenTelemetry JS SDK OTLP parity", () => {
  it("matches every Aspire and Grafana LGTM metric, unit, histogram bound, and PromQL query", async () => {
    const sent: Record<string, unknown> = {};
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      appVersion: "1.6.36",
      build: { kind: "packaged" },
      fetchImpl: async (url, init) => {
        sent[new URL(url).pathname] = JSON.parse(init?.body ?? "{}");
        return { ok: true, status: 200 };
      },
    });
    exporter.start();
    try {
      exporter.setActiveConnections("pwf3", 2);
      exporter.setActiveConnections("legacy", 1);
      exporter.recordFrame({
        peerId: "peer-alpha",
        protocol: "pwf3",
        direction: "sent",
        lane: "rpc",
        frameType: "RPC_ERR",
        wireBytes: 128,
        uncompressedBytes: 256,
        compressed: true,
        method: "collection.read",
        error: "ERR_INTERNAL",
        latencyMs: 12.5,
      });
      exporter.recordFrame({
        peerId: "peer-alpha",
        protocol: "pwf3",
        direction: "received",
        lane: "events",
        frameType: "SUB_RESET",
        wireBytes: 40,
        error: "ERR_OVERLOADED_BUSY",
      });
      exporter.recordRefusal({ peerId: "peer-alpha", reason: "capability_denied", surface: "router" });
      await exporter.traceRequest("peer-alpha", {
        kind: "request",
        id: "req-1",
        protocolVersion: 1,
        sourceInstanceId: "peer-alpha",
        targetInstanceId: "peer-beta",
        createdAt: 1_700_000_000_000,
        method: "operatorRequests.list",
        params: { backend: "codex", threadId: "t-1" },
      }, async () => ({ status: "relayed", targetInstanceId: "peer-beta" }));
      exporter.operatorQueue("peer-beta", "list", "complete", 3);
      await exporter.refresh("navigation.page", "demand", async () => ({ entries: [{ id: "1" }] }));
      exporter.recordOperation("sqlite.commit", 15, "ok");
      exporter.renderer(1, {
        commits: 2,
        commit_ms: 0.75,
        paints: 1,
        paint_ms: 3.5,
        long_tasks: 1,
        long_task_ms: 52.25,
        transcripts: 2,
        items: 14,
        retained_bytes: 2048,
      });

      expect(await exporter.flush({ force: true })).toBe(true);
    } finally {
      exporter.dispose();
    }

    const metricsPayload = sent["/v1/metrics"] as OtlpMetricsPayload;
    const logsPayload = sent["/v1/logs"] as OtlpLogsPayload;
    const tracesPayload = sent["/v1/traces"] as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
        scopeSpans: Array<{ scope: { name: string }; spans: Array<{ name: string }> }>;
      }>;
    };

    // Resource attributes carry multi-profile/multi-machine OTel SemConv identity
    // and stay free of telemetry.sdk.* noise.
    const resourceMap = new Map(
      metricsPayload.resourceMetrics[0].resource.attributes.map((a) => [a.key, a.value]),
    );
    const resourceKeys = [...resourceMap.keys()];
    expect(resourceKeys).toContain("service.name");
    expect(resourceKeys).toContain("service.instance.id");
    expect(resourceKeys).toContain("service.version");
    expect(resourceKeys).toContain("pwragent.build.kind");
    expect(resourceKeys).toContain("pwragent.profile");
    expect(resourceKeys).toContain("host.name");
    expect(resourceKeys).toContain("deployment.environment.name");
    expect(resourceKeys).toContain("process.runtime.name");
    expect(resourceKeys).toContain("process.runtime.version");
    expect(resourceKeys).toContain("process.runtime.description");
    expect(resourceMap.get("deployment.environment.name")).toEqual({ stringValue: "production" });
    expect(resourceMap.get("process.runtime.name")).toEqual({ stringValue: "nodejs" });
    expect(resourceMap.get("service.instance.id")).toMatchObject({
      stringValue: expect.stringMatching(/^[a-z0-9_-]{1,32}:[a-z0-9_-]{1,32}:[a-f0-9]{8}$/),
    });
    expect(resourceKeys.some((key) => key.startsWith("telemetry.sdk."))).toBe(false);
    // Do not set service.namespace: Prometheus would rewrite job to <namespace>/<service>.
    expect(resourceKeys).not.toContain("service.namespace");

    // Scope names match Aspire & Grafana consumers.
    expect(metricsPayload.resourceMetrics[0].scopeMetrics[0].scope).toEqual({
      name: "pwragent.federation.pwf3",
      version: "1.0.0",
    });
    expect(logsPayload.resourceLogs[0].scopeLogs[0].scope).toEqual({
      name: "pwragent.federation.pwf3",
      version: "1.0.0",
    });
    expect(tracesPayload.resourceSpans[0].scopeSpans[0].scope).toEqual({
      name: "pwragent",
    });

    const metricsByName = new Map(
      metricsPayload.resourceMetrics[0].scopeMetrics[0].metrics.map((m) => [m.name, m]),
    );
    expect(metricsByName.get("pwragent.federation.wire.bytes")?.description).toBe(FEDERATION_BYTE_ACCOUNTING);
    expect(metricsByName.get("pwragent.federation.peer.wire.bytes")?.description).toBe(FEDERATION_BYTE_ACCOUNTING);

    const rpcHist = metricsByName.get("pwragent.federation.rpc.duration");
    const opHist = metricsByName.get("pwragent.operation.duration");
    if (!rpcHist || !("histogram" in rpcHist) || !opHist || !("histogram" in opHist)) {
      throw new Error("Missing expected histograms");
    }
    expect(rpcHist.histogram.aggregationTemporality).toBe(2);
    expect(rpcHist.histogram.dataPoints[0].explicitBounds).toEqual([...RPC_DURATION_BOUNDS_MS]);
    expect(opHist.histogram.aggregationTemporality).toBe(2);
    expect(opHist.histogram.dataPoints[0].explicitBounds).toEqual([...OPERATION_DURATION_BOUNDS_MS]);

    // Every Prometheus metric referenced by docs/pwragent-grafana.json must be produced.
    const promNames = new Set<string>();
    for (const metric of metricsByName.values()) {
      const translated = otlpToPrometheusName(metric);
      if ("histogram" in metric) {
        promNames.add(`${translated}_bucket`);
        promNames.add(`${translated}_count`);
        promNames.add(`${translated}_sum`);
      } else {
        promNames.add(translated);
      }
    }
    const referencedQueries = [
      ...grafanaDashboard.templating.list.map((v) => v.query),
      ...grafanaDashboard.panels.flatMap((p) => p.targets.map((t) => t.expr)),
    ];
    for (const query of referencedQueries) {
      const matches = [...query.matchAll(/\b((?:pwragent|process|v8js)_[a-z0-9_]+)\b/g)].map((m) => m[1]);
      expect(matches.length).toBeGreaterThan(0);
      for (const promMetric of matches) {
        expect(promNames.has(promMetric), `${promMetric} missing for query: ${query}`).toBe(true);
      }
    }
  });

  it("ignores OTEL_* environment overrides so endpoint, headers, and resource stay under PwrAgent policy", async () => {
    const prev = {
      OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      OTEL_EXPORTER_OTLP_HEADERS: process.env.OTEL_EXPORTER_OTLP_HEADERS,
      OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME,
      OTEL_RESOURCE_ATTRIBUTES: process.env.OTEL_RESOURCE_ATTRIBUTES,
    };
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://evil.example.test:4318";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer secret-token";
    process.env.OTEL_SERVICE_NAME = "overridden-service";
    process.env.OTEL_RESOURCE_ATTRIBUTES = "secret.tag=should-not-export";

    const requests: Array<{ url: string; headers?: Record<string, string>; body?: string }> = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      fetchImpl: async (url, init) => {
        requests.push({ url, headers: init?.headers, body: init?.body });
        return { ok: true, status: 200 };
      },
    });
    try {
      exporter.recordOperation("sqlite.commit", 25, "ok");
      exporter.recordLogEvent({ severity: "INFO", body: "test.event", attributes: {} });
      expect(await exporter.flush({ force: true })).toBe(true);
    } finally {
      exporter.dispose();
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(requests.map((r) => r.url)).toEqual([
      "http://127.0.0.1:4318/v1/metrics",
      "http://127.0.0.1:4318/v1/logs",
      "http://127.0.0.1:4318/v1/traces",
    ]);
    for (const req of requests) {
      expect(req.headers).toEqual({ "content-type": "application/json" });
      expect(req.body).not.toContain("overridden-service");
      expect(req.body).not.toContain("should-not-export");
      expect(req.body).not.toContain("secret-token");
    }
  });

  it("accounts for HTTP 200 OTLP partialSuccess without retrying accepted batches or leaking collector text", async () => {
    let calls = 0;
    const diagWarn = vi.spyOn(diag, "warn");
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      fetchImpl: async (url) => {
        calls++;
        if (url.endsWith("/v1/metrics")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              partialSuccess: { rejectedDataPoints: "3", errorMessage: "collector-private-detail" },
            }),
          };
        }
        if (url.endsWith("/v1/logs")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              partialSuccess: { rejectedLogRecords: 2, errorMessage: "collector-private-log" },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            partialSuccess: { rejectedSpans: 1, errorMessage: "collector-private-span" },
          }),
        };
      },
    });
    try {
      exporter.recordOperation("sqlite.commit", 25, "ok");
      exporter.recordLogEvent({ severity: "WARN", body: "federation.refusal", attributes: {} });
      expect(await exporter.flush({ force: true })).toBe(true);
      // A second flush must not replay any already-acknowledged signals.
      expect(await exporter.flush({ force: true })).toBe(true);
      expect(calls).toBe(3);

      const status = exporter.status();
      expect(status).toMatchObject({
        exportedBatches: 1,
        failedBatches: 0,
        consecutiveFailures: 0,
        partialRejections: 6,
      });
      expect(JSON.stringify(status)).not.toContain("collector-private");
      expect(diagWarn).not.toHaveBeenCalled();
    } finally {
      diagWarn.mockRestore();
      exporter.dispose();
    }
  });

  it("reports fresh gauge values even when the system wall clock jumps backwards", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const exporter = new Pwf3OtlpExporter({ endpoint, now: () => fakeNow });
    try {
      exporter.start();
      exporter.renderer(1, {
        commits: 1,
        commit_ms: 1,
        paints: 0,
        paint_ms: 0,
        long_tasks: 0,
        long_task_ms: 0,
        transcripts: 2,
        items: 9,
        retained_bytes: 512,
      });
      const first = await exporter.collectMetricsPayload();
      const readGauge = (payload: OtlpMetricsPayload, name: string) => {
        const m = payload.resourceMetrics[0].scopeMetrics[0].metrics.find((item) => item.name === name);
        if (!m || !("gauge" in m)) throw new Error(`missing gauge ${name}`);
        return Number(m.gauge.dataPoints[0].asInt);
      };
      expect(readGauge(first, "pwragent.renderer.items")).toBe(9);

      // Simulate an NTP backward step of 10 seconds before the window closes.
      fakeNow -= 10_000;
      exporter.renderer(1);
      const second = await exporter.collectMetricsPayload();
      expect(readGauge(second, "pwragent.renderer.items")).toBe(0);
      expect(readGauge(second, "pwragent.renderer.transcripts")).toBe(0);
    } finally {
      nowSpy.mockRestore();
      exporter.dispose();
    }
  });

  it("caps high-cardinality series at 512 with otel.metric.overflow while preserving total counts", async () => {
    const exporter = new Pwf3OtlpExporter({ endpoint });
    try {
      for (let i = 0; i < 600; i++) {
        exporter.recordRefusal({ reason: `reason-${i}`, surface: "router" });
      }
      const payload = await exporter.collectMetricsPayload();
      const refusals = payload.resourceMetrics[0].scopeMetrics[0].metrics.find(
        (m) => m.name === "pwragent.federation.refusals",
      );
      if (!refusals || !("sum" in refusals)) throw new Error("missing refusals sum");
      expect(refusals.sum.dataPoints.length).toBeLessThanOrEqual(512);
      const total = refusals.sum.dataPoints.reduce((acc, dp) => acc + Number(dp.asInt), 0);
      expect(total).toBe(600);
      expect(
        refusals.sum.dataPoints.some((dp) =>
          dp.attributes.some((a) => a.key === "otel.metric.overflow" && "boolValue" in a.value && a.value.boolValue),
        ),
      ).toBe(true);
    } finally {
      exporter.dispose();
    }
  });

  it("keys multiple profiles and machines cleanly in service.instance.id and resource attributes", async () => {
    const captureResource = async (options: {
      hostName: string;
      profileName: string;
      buildKind: "packaged" | "development";
      instanceId: string;
    }) => {
      const exporter = new Pwf3OtlpExporter({
        endpoint,
        instanceId: options.instanceId,
        hostName: options.hostName,
        profileName: options.profileName,
        appVersion: "1.6.42",
        build: options.buildKind === "development"
          ? { kind: "development", commitSha: "f32fbc4641" }
          : { kind: "packaged" },
      });
      try {
        const payload = await exporter.collectMetricsPayload();
        expect(JSON.stringify(payload)).not.toContain(options.instanceId);
        return new Map(
          payload.resourceMetrics[0].resource.attributes.map((a) => [a.key, a.value]),
        );
      } finally {
        exporter.dispose();
      }
    };

    const mbpDefault = await captureResource({
      hostName: "Harold-MBP-M5-Max.local",
      profileName: "default",
      buildKind: "packaged",
      instanceId: "pwr_secret_mbp_default",
    });
    const mbpDev = await captureResource({
      hostName: "Harold-MBP-M5-Max.local",
      profileName: "dev",
      buildKind: "development",
      instanceId: "pwr_secret_mbp_dev",
    });
    const miniDefault = await captureResource({
      hostName: "harold-mac-mini-m4.taildd15ae.ts.net",
      profileName: "default",
      buildKind: "packaged",
      instanceId: "pwr_secret_mini_default",
    });
    const ipv4Outpost = await captureResource({
      hostName: "192.168.1.42",
      profileName: "outpost",
      buildKind: "packaged",
      instanceId: "pwr_secret_outpost",
    });

    const idOf = (m: Map<string, unknown>) =>
      (m.get("service.instance.id") as { stringValue: string }).stringValue;

    expect(idOf(mbpDefault)).toMatch(/^harold-mbp-m5-max:default:[a-f0-9]{8}$/);
    expect(idOf(mbpDev)).toMatch(/^harold-mbp-m5-max:dev:[a-f0-9]{8}$/);
    expect(idOf(miniDefault)).toMatch(/^harold-mac-mini-m4:default:[a-f0-9]{8}$/);
    expect(idOf(ipv4Outpost)).toMatch(/^192-168-1-42:outpost:[a-f0-9]{8}$/);

    // Every machine/profile combination gets a distinct instance key while sharing service.name.
    expect(new Set([idOf(mbpDefault), idOf(mbpDev), idOf(miniDefault), idOf(ipv4Outpost)]).size).toBe(4);
    expect(mbpDefault.get("host.name")).toEqual({ stringValue: "Harold-MBP-M5-Max.local" });
    expect(mbpDefault.get("pwragent.profile")).toEqual({ stringValue: "default" });
    expect(mbpDefault.get("deployment.environment.name")).toEqual({ stringValue: "production" });
    expect(mbpDev.get("pwragent.profile")).toEqual({ stringValue: "dev" });
    expect(mbpDev.get("deployment.environment.name")).toEqual({ stringValue: "development" });
    expect(miniDefault.get("host.name")).toEqual({ stringValue: "harold-mac-mini-m4.taildd15ae.ts.net" });
  });

  it("aborts cleanly if stop() lands before /v1/metrics POST starts and requeues logs", async () => {
    const urls: string[] = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      fetchImpl: async (url) => {
        urls.push(url);
        return { ok: true, status: 200 };
      },
    });
    try {
      exporter.start();
      exporter.recordLogEvent({ severity: "INFO", body: "federation.session.opened", attributes: {} });
      const pending = exporter.flush();
      exporter.stop();
      expect(await pending).toBe(false);
      expect(urls).toEqual([]);

      exporter.start();
      expect(await exporter.flush({ force: true })).toBe(true);
      expect(urls).toContain("http://127.0.0.1:4318/v1/logs");
    } finally {
      exporter.dispose();
    }
  });
});
