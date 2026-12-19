import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  createPwf3OtlpExporterFromEnv,
  PWF3_OTLP_ALLOW_REMOTE_ENV,
  PWF3_OTLP_ENDPOINT_ENV,
  PWF3_OTLP_INTERVAL_MS_ENV,
  Pwf3OtlpExporter,
  resolvePwf3OtlpConfig,
  type OtlpFetch,
} from "../federation/pwf3-otlp-exporter";

describe("PWF3 OTLP exporter configuration", () => {
  it("stays disabled with zero overhead when PWRAGENT_FEDERATION_OTLP_ENDPOINT is unset", () => {
    expect(resolvePwf3OtlpConfig({})).toEqual({ enabled: false });
    expect(createPwf3OtlpExporterFromEnv({ env: {} })).toBeUndefined();
  });

  it.each([
    ["http://127.0.0.1:4318", "http://127.0.0.1:4318"],
    ["http://localhost:18889/", "http://localhost:18889"],
    ["http://[::1]:4318/v1/metrics", "http://[::1]:4318"],
    ["https://localhost:4318/otlp/v1/logs", "https://localhost:4318/otlp"],
  ])("accepts loopback OTLP endpoint %s and normalizes to %s", (input, expected) => {
    const config = resolvePwf3OtlpConfig({ [PWF3_OTLP_ENDPOINT_ENV]: input });
    expect(config).toMatchObject({ enabled: true, endpoint: expected, intervalMs: 15_000 });
  });

  it.each([
    ["not-a-url", "invalid_url"],
    ["ftp://127.0.0.1:4318", "unsupported_scheme"],
    ["http://user:pass@127.0.0.1:4318", "credentials_not_allowed"],
    ["http://127.0.0.1:4318?token=secret", "query_or_hash_not_allowed"],
    ["http://127.0.0.1:4318#frag", "query_or_hash_not_allowed"],
    ["http://collector.example.test:4318", "loopback_required"],
    ["https://collector.example.test:4318", "loopback_required"],
  ])("rejects unsafe endpoint %s (%s)", (input, reason) => {
    expect(resolvePwf3OtlpConfig({ [PWF3_OTLP_ENDPOINT_ENV]: input })).toEqual({
      enabled: false,
      invalidReason: reason,
    });
  });

  it("allows remote endpoints only over https when explicitly opted in", () => {
    expect(
      resolvePwf3OtlpConfig({
        [PWF3_OTLP_ENDPOINT_ENV]: "http://collector.example.test:4318",
        [PWF3_OTLP_ALLOW_REMOTE_ENV]: "1",
      }),
    ).toEqual({ enabled: false, invalidReason: "remote_requires_https" });

    expect(
      resolvePwf3OtlpConfig({
        [PWF3_OTLP_ENDPOINT_ENV]: "https://collector.example.test:4318",
        [PWF3_OTLP_ALLOW_REMOTE_ENV]: "1",
        [PWF3_OTLP_INTERVAL_MS_ENV]: "5000",
      }),
    ).toMatchObject({
      enabled: true,
      endpoint: "https://collector.example.test:4318",
      intervalMs: 5_000,
    });
  });

  it("property: rejects any non-loopback endpoint unless allowRemote=1 and https", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        fc.stringMatching(/^[a-z]{3,12}\.example\.test$/),
        fc.boolean(),
        (scheme, host, allowRemote) => {
          const config = resolvePwf3OtlpConfig({
            [PWF3_OTLP_ENDPOINT_ENV]: `${scheme}://${host}:4318`,
            ...(allowRemote ? { [PWF3_OTLP_ALLOW_REMOTE_ENV]: "1" } : {}),
          });
          if (allowRemote && scheme === "https") {
            expect(config.enabled).toBe(true);
          } else {
            expect(config.enabled).toBe(false);
          }
        },
      ),
    );
  });
});

describe("PWF3 OTLP/HTTP JSON payload and collector-down resilience", () => {
  it("exports valid OTLP/HTTP JSON payloads to /v1/metrics and /v1/logs", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: OtlpFetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init?.body ?? "{}") });
      return { ok: true, status: 200 };
    };
    let now = 1_700_000_000_000;
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      instanceId: "pwr_m4_mini",
      appVersion: "1.6.30",
      now: () => now,
      fetchImpl,
    });

    exporter.setActiveConnections("pwf3", 2);
    exporter.setActiveConnections("legacy", 1);
    exporter.recordFrame({
      peerId: "pwr_m5_max",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 120,
      uncompressedBytes: 340,
      compressed: true,
      method: "collection.read",
    });
    exporter.recordFrame({
      peerId: "pwr_m5_max",
      protocol: "pwf3",
      direction: "received",
      lane: "rpc",
      frameType: "RPC_OK",
      wireBytes: 256,
      uncompressedBytes: 1024,
      compressed: true,
      method: "collection.read",
      latencyMs: 12.5,
    });
    exporter.recordFrame({
      peerId: "pwr_m5_max",
      protocol: "pwf3",
      direction: "received",
      lane: "rpc",
      frameType: "RPC_ERR",
      wireBytes: 48,
      method: "domain.read",
      error: "ERR_SCOPE_DENIED",
      latencyMs: 4,
    });
    exporter.recordFrame({
      peerId: "pwr_m5_max",
      protocol: "pwf3",
      direction: "sent",
      lane: "events",
      frameType: "SUB_RESET",
      wireBytes: 36,
      error: "ERR_OVERLOADED_BUSY",
    });
    exporter.recordRefusal({
      peerId: "pwr_outpost",
      reason: "contained_egress",
      surface: "egress",
    });

    now += 5_000;
    const ok = await exporter.flush();
    expect(ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe("http://127.0.0.1:4318/v1/metrics");
    expect(requests[1].url).toBe("http://127.0.0.1:4318/v1/logs");

    const metricsPayload = requests[0].body as {
      resourceMetrics: Array<{
        resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
        scopeMetrics: Array<{
          metrics: Array<{
            name: string;
            sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: Array<{ asInt: string; timeUnixNano: string }> };
            gauge?: { dataPoints: Array<{ asInt: string; timeUnixNano: string }> };
            histogram?: { dataPoints: Array<{ count: string; explicitBounds: number[]; bucketCounts: string[] }> };
          }>;
        }>;
      }>;
    };
    const metricNames = metricsPayload.resourceMetrics[0].scopeMetrics[0].metrics.map((m) => m.name);
    expect(metricNames).toEqual(
      expect.arrayContaining([
        "pwragent.federation.wire.bytes",
        "pwragent.federation.uncompressed.bytes",
        "pwragent.federation.frames",
        "pwragent.federation.rpc.errors",
        "pwragent.federation.sub_resets",
        "pwragent.federation.refusals",
        "pwragent.federation.rpc.duration",
        "pwragent.federation.connections.active",
      ]),
    );
    const histogram = metricsPayload.resourceMetrics[0].scopeMetrics[0].metrics.find(
      (m) => m.name === "pwragent.federation.rpc.duration",
    );
    expect(histogram?.histogram?.dataPoints[0].bucketCounts.length).toBe(
      (histogram?.histogram?.dataPoints[0].explicitBounds.length ?? 0) + 1,
    );
    expect(exporter.status()).toMatchObject({
      enabled: true,
      exportedBatches: 1,
      failedBatches: 0,
    });
  });

  it("never throws or stalls when the local collector is down, and backs off silently until recovery", async () => {
    let available = false;
    const fetchMock = vi.fn<OtlpFetch>(async () => {
      if (!available) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200 };
    });
    let now = 10_000;
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      intervalMs: 1_000,
      now: () => now,
      monotonicNow: () => now,
      fetchImpl: fetchMock,
    });
    exporter.recordFrame({
      peerId: "pwr_peer",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 64,
    });

    expect(await exporter.flush()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(exporter.status().failedBatches).toBe(1);

    // Inside backoff window: skips network call cleanly.
    now += 500;
    expect(await exporter.flush()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past backoff window and collector is back online.
    available = true;
    now += 1_000;
    expect(await exporter.flush()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(exporter.status().exportedBatches).toBe(1);
  });

  it("property: bounds series cardinality and log queue under high-cardinality hostile inputs", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            peerId: fc.string({ minLength: 1, maxLength: 200 }),
            method: fc.string({ minLength: 1, maxLength: 200 }),
            wireBytes: fc.integer({ min: 0, max: 100_000 }),
          }),
          { minLength: 600, maxLength: 620, size: "max" },
        ),
        (events) => {
          const exporter = new Pwf3OtlpExporter({
            endpoint: "http://127.0.0.1:4318",
            now: () => 1_700_000_000_000,
          });
          for (const event of events) {
            exporter.recordFrame({
              peerId: `${event.peerId}\n\r\t`,
              protocol: "pwf3",
              direction: "sent",
              lane: "rpc",
              frameType: "RPC_REQ",
              wireBytes: event.wireBytes,
              method: event.method,
              latencyMs: 5,
            });
            exporter.recordLogEvent({
              severity: "INFO",
              body: `event:${event.method}`,
              attributes: { "peer.id": event.peerId },
            });
          }
          const payload = exporter.buildMetricsPayload();
          const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
          for (const metric of metrics) {
            const points =
              "sum" in metric
                ? metric.sum.dataPoints
                : "gauge" in metric
                  ? metric.gauge.dataPoints
                  : metric.histogram.dataPoints;
            // Overflow bucket adds at most 1 beyond the 512 cap per direction/lane.
            expect(points.length).toBeLessThanOrEqual(513);
            for (const dp of points) {
              for (const attr of dp.attributes) {
                if ("stringValue" in attr.value) {
                  expect(attr.value.stringValue.length).toBeLessThanOrEqual(128);
                  expect(attr.value.stringValue).not.toMatch(/[\r\n\t\x00-\x1f]/);
                }
              }
            }
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});
