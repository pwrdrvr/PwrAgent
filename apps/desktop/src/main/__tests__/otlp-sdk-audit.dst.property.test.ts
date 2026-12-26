import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import {
  Pwf3OtlpExporter,
  type OtlpLogsPayload,
  type OtlpMetricsPayload,
} from "../federation/pwf3-otlp-exporter";
import {
  DynamicOtlpResource,
  formatOtlpServiceInstanceId,
  sanitizeProfileSegment,
  shortHostSegment,
} from "../federation/otlp-sdk-transport";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const endpoint = "http://127.0.0.1:4318";

function extractSumTotal(payload: OtlpMetricsPayload, metricName: string): number {
  const metric = payload.resourceMetrics[0]?.scopeMetrics[0]?.metrics.find(
    (entry) => entry.name === metricName,
  );
  if (!metric || !("sum" in metric)) return 0;
  return metric.sum.dataPoints.reduce((acc, dp) => acc + Number(dp.asInt), 0);
}

function extractHistogramCount(payload: OtlpMetricsPayload, metricName: string): number {
  const metric = payload.resourceMetrics[0]?.scopeMetrics[0]?.metrics.find(
    (entry) => entry.name === metricName,
  );
  if (!metric || !("histogram" in metric)) return 0;
  return metric.histogram.dataPoints.reduce((acc, dp) => acc + Number(dp.count), 0);
}

describe("Scaling Audit: multi-flush cardinality and resource allocation", () => {
  it("caps cumulative metric series at <= 512 across n, 2n, 4n flushes with fresh hostile labels while conserving totals", async () => {
    const perFlushBatch = 140;
    const maxPointsByScale: number[] = [];

    for (const flushCount of [1, 2, 4]) {
      let lastMetrics: OtlpMetricsPayload | undefined;
      const exporter = new Pwf3OtlpExporter({
        endpoint,
        fetchImpl: async (url, init) => {
          if (url.endsWith("/v1/metrics")) {
            lastMetrics = JSON.parse(init?.body ?? "{}") as OtlpMetricsPayload;
          }
          return { ok: true, status: 200 };
        },
      });
      try {
        let totalRecorded = 0;
        for (let flushIdx = 0; flushIdx < flushCount; flushIdx += 1) {
          for (let i = 0; i < perFlushBatch; i += 1) {
            const id = flushIdx * perFlushBatch + i;
            exporter.recordFrame({
              peerId: `peer-${id % 32}`,
              protocol: "pwf3",
              direction: "received",
              lane: `lane-${id}`,
              frameType: "RPC_ERR",
              wireBytes: 10,
              method: `method-${id}`,
              error: `ERR_${id}`,
              latencyMs: 5,
            });
            exporter.recordRefusal({
              peerId: `peer-${id % 32}`,
              reason: `reason-${id}`,
              surface: `surface-${id % 4}`,
            });
            totalRecorded += 1;
          }
          expect(await exporter.flush({ force: true })).toBe(true);
        }

        expect(lastMetrics).toBeDefined();
        const metrics = lastMetrics!.resourceMetrics[0].scopeMetrics[0].metrics;
        let maxPoints = 0;
        for (const metric of metrics) {
          const count = "sum" in metric
            ? metric.sum.dataPoints.length
            : "gauge" in metric
              ? metric.gauge.dataPoints.length
              : metric.histogram.dataPoints.length;
          maxPoints = Math.max(maxPoints, count);
          expect(count, `${metric.name} at ${flushCount} flushes`).toBeLessThanOrEqual(512);
        }
        expect(extractSumTotal(lastMetrics!, "pwragent.federation.wire.bytes")).toBe(totalRecorded * 10);
        expect(extractSumTotal(lastMetrics!, "pwragent.federation.refusals")).toBe(totalRecorded);
        expect(extractHistogramCount(lastMetrics!, "pwragent.federation.rpc.duration")).toBe(totalRecorded);
        maxPointsByScale.push(maxPoints);
      } finally {
        exporter.dispose();
      }
    }

    // 4n flushes (560 distinct labels) must not grow beyond the 512 ceiling.
    expect(maxPointsByScale[2]).toBeLessThanOrEqual(512);
  });

  it("does not rebuild DynamicOtlpResource on repeated setIdentity calls with unchanged values", () => {
    const resource = new DynamicOtlpResource({
      appVersion: "1.6.36",
      build: { kind: "development", commitSha: "abc1234", detachedHead: true },
      hostName: "Harold-MBP-M5-Max.local",
      profileName: "dev",
    });
    const firstAttrs = resource.attributes;
    resource.setIdentity({
      appVersion: "1.6.36",
      build: { kind: "development", commitSha: "abc1234", detachedHead: true },
      hostName: "Harold-MBP-M5-Max.local",
      profileName: "dev",
    });
    expect(resource.attributes).toBe(firstAttrs);
  });

  it("always produces Aspire/Prometheus-safe, collision-free service.instance.id keys for hostile host/profile inputs", () => {
    const cleanSegment = /^[a-z0-9_](?:[a-z0-9_-]{0,30}[a-z0-9_])?$/;
    const cleanId = /^[a-z0-9_](?:[a-z0-9_-]{0,30}[a-z0-9_])?:[a-z0-9_](?:[a-z0-9_-]{0,30}[a-z0-9_])?:[a-f0-9]{8}$/;

    // Pinned counterexamples: trailing dash after 32-char slice, leading dot, and repeated dashes.
    expect(shortHostSegment(`${"a".repeat(31)}!bbb`)).toBe("a".repeat(31));
    expect(shortHostSegment(".my-mac.local")).toBe("my-mac");
    expect(shortHostSegment(`a${"-".repeat(40)}b`)).toBe("a-b");

    fc.assert(
      fc.property(
        fc.string({ maxLength: 160 }),
        fc.string({ maxLength: 160 }),
        fc.string({ maxLength: 160 }),
        fc.string({ maxLength: 160 }),
        (hostA, profileA, hostB, profileB) => {
          const hA = shortHostSegment(hostA);
          const pA = sanitizeProfileSegment(profileA);
          const idA = formatOtlpServiceInstanceId({ hostName: hostA, profileName: profileA, runId: "a1b2c3d4" });
          const idB = formatOtlpServiceInstanceId({ hostName: hostB, profileName: profileB, runId: "a1b2c3d4" });
          expect(hA).toMatch(cleanSegment);
          expect(pA).toMatch(cleanSegment);
          expect(hA).not.toContain("--");
          expect(pA).not.toContain("--");
          expect(idA).toMatch(cleanId);
          expect(idB).toMatch(cleanId);
          // Distinct normalized (host, profile) pairs never collide under the same runId.
          const sameKey =
            hA === shortHostSegment(hostB)
            && pA === sanitizeProfileSegment(profileB);
          expect(idA === idB).toBe(sameKey);
        },
      ),
      { numRuns: dstRunCount(50) },
    );
  });

  it("never wipes known host, profile, version, or build on undefined or blank setIdentity calls", () => {
    expect(new DynamicOtlpResource({ appVersion: "   " }).attributes["service.version"]).toBeUndefined();

    const resource = new DynamicOtlpResource({
      appVersion: "1.6.42",
      build: { kind: "development", commitSha: "abc1234", detachedHead: true },
      hostName: "Harold-Mac-Mini-M4.local",
      profileName: "dev",
    });
    const before = resource.attributes;
    resource.setIdentity({
      appVersion: "   ",
      build: undefined,
      hostName: "   ",
      profileName: "   ",
    });
    expect(resource.attributes).toBe(before);
    resource.setIdentity({
      appVersion: " 1.6.42 ",
      hostName: " Harold-Mac-Mini-M4.local ",
      profileName: " dev ",
    });
    expect(resource.attributes).toBe(before);
    expect(resource.attributes["service.version"]).toBe("1.6.42");
    expect(resource.attributes["pwragent.profile"]).toBe("dev");
    expect(resource.attributes["host.name"]).toBe("Harold-Mac-Mini-M4.local");
    expect(resource.attributes["pwragent.build.kind"]).toBe("development");
    expect(resource.attributes["deployment.environment.name"]).toBe("development");
  });
});

describe("MBT Regressions: hostile numeric inputs and backward NTP jumps", () => {
  it("never throws or poisons spans and counters on NaN, Infinity, or negative durations and renderer batches", async () => {
    const traces: Array<{ startTimeUnixNano: string; endTimeUnixNano: string }> = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/traces")) {
          const body = JSON.parse(init?.body ?? "{}") as {
            resourceSpans: Array<{
              scopeSpans: Array<{ spans: Array<{ startTimeUnixNano: string; endTimeUnixNano: string }> }>;
            }>;
          };
          traces.push(...body.resourceSpans[0].scopeSpans[0].spans);
        }
        return { ok: true, status: 200 };
      },
    });
    try {
      exporter.start();
      // Hostile non-finite, huge finite, and negative operation durations must never throw BigInt RangeError.
      expect(() => exporter.recordOperation("sqlite.commit", Number.NaN, "error")).not.toThrow();
      expect(() => exporter.recordOperation("sqlite.commit", Number.POSITIVE_INFINITY, "error")).not.toThrow();
      expect(() => exporter.recordOperation("sqlite.commit", Number.MAX_VALUE, "error")).not.toThrow();
      expect(() => exporter.recordOperation("sqlite.commit", -42, "error")).not.toThrow();
      // Direct recordOperation calls must sanitize trigger on both metrics and spans.
      exporter.recordOperation("sqlite.commit", 15, "ok", "  bad\r\ntrigger\u0007  ");

      // Hostile renderer batches must not poison live window sums or cumulative counters.
      exporter.renderer(1, {
        transcripts: Number.NaN,
        items: -5,
        retained_bytes: Number.POSITIVE_INFINITY,
        commits: Number.NaN,
        commit_ms: Number.NaN,
        paints: -2,
        paint_ms: Number.POSITIVE_INFINITY,
        long_tasks: 1,
        long_task_ms: -10,
      });
      exporter.renderer(1, {
        transcripts: 2,
        items: 7,
        retained_bytes: 256,
        commits: 3,
        commit_ms: 1.5,
        paints: 1,
        paint_ms: 2.25,
        long_tasks: 0,
        long_task_ms: 0,
      });
      exporter.renderer(1);

      const payload = await exporter.collectMetricsPayload();
      expect(JSON.stringify(payload)).not.toMatch(/NaN|Infinity/);
      const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
      const items = metrics.find((m) => m.name === "pwragent.renderer.items");
      const commits = metrics.find((m) => m.name === "pwragent.renderer.commits");
      const commitDur = metrics.find((m) => m.name === "pwragent.renderer.commit.duration");
      expect(items && "gauge" in items ? Number(items.gauge.dataPoints[0].asInt) : -1).toBe(0);
      expect(commits && "sum" in commits ? Number(commits.sum.dataPoints[0].asInt) : -1).toBe(3);
      expect(commitDur && "sum" in commitDur ? commitDur.sum.dataPoints[0].asDouble : -1).toBe(1.5);

      const opDuration = metrics.find((m) => m.name === "pwragent.operation.duration");
      const triggers = opDuration && "histogram" in opDuration
        ? opDuration.histogram.dataPoints.flatMap((dp) =>
          dp.attributes.filter((a) => a.key === "trigger" && "stringValue" in a.value)
            .map((a) => ("stringValue" in a.value ? a.value.stringValue : "")),
        )
        : [];
      expect(triggers).toContain("badtrigger");
      expect(JSON.stringify(payload)).not.toMatch(/\\r|\\n|\\u0007/);

      expect(await exporter.flush({ force: true })).toBe(true);
      expect(traces).toHaveLength(5);
      for (const span of traces) {
        expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true);
      }
    } finally {
      exporter.dispose();
    }
  });

  it("preserves low and zero epoch timestamps on emitted log records as HrTime tuples", async () => {
    const sentLogs: OtlpLogsPayload[] = [];
    let currentMs = 0;
    const exporter = new Pwf3OtlpExporter({
      endpoint,
      now: () => currentMs,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/logs")) {
          sentLogs.push(JSON.parse(init?.body ?? "{}") as OtlpLogsPayload);
        }
        return { ok: true, status: 200 };
      },
    });
    try {
      exporter.recordLogEvent({ severity: "INFO", body: "epoch.zero", attributes: {} });
      currentMs = 1_000;
      exporter.recordLogEvent({ severity: "INFO", body: "epoch.low", attributes: {} });
      expect(await exporter.flush({ force: true })).toBe(true);
      const records = sentLogs[0].resourceLogs[0].scopeLogs[0].logRecords;
      expect(records.map((r) => r.timeUnixNano)).toEqual(["0", "1000000000"]);
      expect(records.map((r) => r.observedTimeUnixNano)).toEqual(["0", "1000000000"]);
    } finally {
      exporter.dispose();
    }
  });

  it("keeps timeUnixNano >= startTimeUnixNano on cumulative sums and histograms across backward Date.now() NTP jumps", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const exporter = new Pwf3OtlpExporter({ endpoint, now: () => fakeNow });
    try {
      exporter.start();
      exporter.recordFrame({
        peerId: "peer-1",
        protocol: "pwf3",
        direction: "sent",
        lane: "rpc",
        frameType: "RPC_OK",
        wireBytes: 64,
        latencyMs: 3.5,
      });
      exporter.recordOperation("sqlite.commit", 12, "ok");

      // Step real wall clock backward by 1 hour before collecting metrics.
      fakeNow -= 3_600_000;
      const payload = await exporter.collectMetricsPayload();
      for (const metric of payload.resourceMetrics[0].scopeMetrics[0].metrics) {
        if ("sum" in metric) {
          for (const dp of metric.sum.dataPoints) {
            expect(BigInt(dp.timeUnixNano) >= BigInt(dp.startTimeUnixNano), metric.name).toBe(true);
          }
        } else if ("histogram" in metric) {
          for (const dp of metric.histogram.dataPoints) {
            expect(BigInt(dp.timeUnixNano) >= BigInt(dp.startTimeUnixNano), metric.name).toBe(true);
          }
        }
      }
    } finally {
      nowSpy.mockRestore();
      exporter.dispose();
    }
  });
});

type CollectorMode = "ok" | "partial" | "http503" | "timeout" | "unreachable";
type AuditOp =
  | { kind: "frame"; peer: number; bytes: number }
  | { kind: "log" }
  | { kind: "slowOp"; ms: number }
  | { kind: "renderer"; window: number; items: number }
  | { kind: "closeWindow"; window: number }
  | { kind: "flush"; force: boolean }
  | { kind: "restart" }
  | { kind: "mode"; mode: CollectorMode }
  | { kind: "step" }
  | { kind: "clockJump"; deltaMs: number };

const auditOpArb: fc.Arbitrary<AuditOp> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant("frame" as const),
      peer: fc.integer({ min: 1, max: 6 }),
      bytes: fc.integer({ min: 1, max: 500 }),
    }),
    weight: 3,
  },
  { arbitrary: fc.constant({ kind: "log" as const }), weight: 2 },
  {
    arbitrary: fc.record({
      kind: fc.constant("slowOp" as const),
      ms: fc.integer({ min: 10, max: 50 }),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("renderer" as const),
      window: fc.integer({ min: 1, max: 3 }),
      items: fc.integer({ min: 0, max: 10 }),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("closeWindow" as const),
      window: fc.integer({ min: 1, max: 3 }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("flush" as const),
      force: fc.boolean(),
    }),
    weight: 3,
  },
  { arbitrary: fc.constant({ kind: "restart" as const }), weight: 2 },
  {
    arbitrary: fc.record({
      kind: fc.constant("mode" as const),
      mode: fc.constantFrom<CollectorMode>("ok", "partial", "http503", "timeout", "unreachable"),
    }),
    weight: 2,
  },
  { arbitrary: fc.constant({ kind: "step" as const }), weight: 3 },
  {
    arbitrary: fc.record({
      kind: fc.constant("clockJump" as const),
      deltaMs: fc.integer({ min: -120_000, max: 120_000 }),
    }),
    weight: 1,
  },
);

function makeAbortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

async function replayMultiSignalDst(scheduler: fc.Scheduler, ops: AuditOp[]): Promise<void> {
  const clock = createSimulatedClock();
  const realDateNow = Date.now;
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock.now());
  let monoMs = 10_000;
  let mode: CollectorMode = "ok";
  let expectedWireBytes = 0;
  let expectedLogs = 0;
  let expectedPartialRejections = 0;
  const deliveredLogs = new Set<number>();
  let lastAcceptedMetrics: OtlpMetricsPayload | undefined;
  const liveWindows = new Map<number, number>();
  const inFlight = new Set<Promise<boolean>>();

  const arrive = scheduler.scheduleFunction(async function deliver(_url: string) {});
  const exporter = new Pwf3OtlpExporter({
    endpoint,
    intervalMs: 300_000,
    now: clock.now,
    monotonicNow: () => monoMs,
    fetchImpl: async (url, init) => {
      await arrive(url);
      if (init?.signal?.aborted) throw makeAbortError();
      if (mode === "http503") return { ok: false, status: 503 };
      if (mode === "timeout") {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (mode === "unreachable") throw new TypeError("fetch failed");

      const body = init?.body ?? "{}";
      if (url.endsWith("/v1/metrics")) {
        const parsed = JSON.parse(body) as OtlpMetricsPayload;
        for (const m of parsed.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? []) {
          if ("sum" in m) {
            for (const dp of m.sum.dataPoints) {
              expect(BigInt(dp.timeUnixNano) >= BigInt(dp.startTimeUnixNano)).toBe(true);
            }
          }
        }
        lastAcceptedMetrics = parsed;
        if (mode === "partial") {
          expectedPartialRejections += 2;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              partialSuccess: { rejectedDataPoints: 2, errorMessage: "private-collector-detail" },
            }),
          };
        }
      } else if (url.endsWith("/v1/logs")) {
        const parsed = JSON.parse(body) as OtlpLogsPayload;
        for (const rec of parsed.resourceLogs[0]?.scopeLogs[0]?.logRecords ?? []) {
          const seq = rec.attributes.find((a) => a.key === "seq");
          if (seq && "intValue" in seq.value) deliveredLogs.add(Number(seq.value.intValue));
        }
        if (mode === "partial") {
          expectedPartialRejections += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              partialSuccess: { rejectedLogRecords: 1, errorMessage: "private-log-detail" },
            }),
          };
        }
      } else if (url.endsWith("/v1/traces")) {
        const parsed = JSON.parse(body) as {
          resourceSpans: Array<{
            scopeSpans: Array<{
              spans: Array<{ spanId: string; parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string }>;
            }>;
          }>;
        };
        const spans = parsed.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
        const ids = new Set(spans.map((s) => s.spanId));
        for (const span of spans) {
          expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true);
          if (span.parentSpanId) expect(ids.has(span.parentSpanId)).toBe(true);
        }
        if (mode === "partial") {
          expectedPartialRejections += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ partialSuccess: { rejectedSpans: 1 } }),
          };
        }
      }
      return { ok: true, status: 200 };
    },
  });

  const track = (promise: Promise<boolean>) => {
    inFlight.add(promise);
    void promise.then(() => inFlight.delete(promise));
  };

  exporter.start();
  try {
    for (const op of ops) {
      switch (op.kind) {
        case "frame":
          exporter.recordFrame({
            peerId: `peer-${op.peer}`,
            protocol: "pwf3",
            direction: "sent",
            lane: "rpc",
            frameType: "RPC_REQ",
            wireBytes: op.bytes,
          });
          expectedWireBytes += op.bytes;
          break;
        case "log":
          exporter.recordLogEvent({
            severity: "INFO",
            body: "audit.event",
            attributes: { seq: expectedLogs },
          });
          expectedLogs += 1;
          break;
        case "slowOp":
          exporter.recordOperation("sqlite.commit", op.ms, "ok");
          break;
        case "renderer":
          liveWindows.set(op.window, op.items);
          exporter.renderer(op.window, {
            transcripts: 1,
            items: op.items,
            retained_bytes: op.items * 16,
            commits: 1,
            commit_ms: 0.5,
            paints: 0,
            paint_ms: 0,
            long_tasks: 0,
            long_task_ms: 0,
          });
          break;
        case "closeWindow":
          liveWindows.delete(op.window);
          exporter.renderer(op.window);
          break;
        case "flush":
          track(exporter.flush({ force: op.force }));
          break;
        case "restart":
          exporter.stop();
          liveWindows.clear();
          exporter.start();
          break;
        case "mode":
          mode = op.mode;
          break;
        case "step":
          if (scheduler.count() > 0) await scheduler.waitOne();
          await new Promise<void>((resolve) => setImmediate(resolve));
          break;
        case "clockJump":
          clock.jump(op.deltaMs);
          if (op.deltaMs > 0) monoMs += op.deltaMs;
          break;
      }
    }

    // Recover collector and settle all in-flight and pending exports.
    mode = "ok";
    await drainSchedulerUntil(scheduler, () => inFlight.size === 0 && scheduler.count() === 0);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      monoMs += 1_000;
      clock.advance(1_000);
      track(exporter.flush({ force: true }));
      await drainSchedulerUntil(scheduler, () => inFlight.size === 0 && scheduler.count() === 0);
      const metricsOk = expectedWireBytes === 0
        || (lastAcceptedMetrics !== undefined
          && extractSumTotal(lastAcceptedMetrics, "pwragent.federation.wire.bytes") === expectedWireBytes);
      if (metricsOk && deliveredLogs.size >= Math.min(expectedLogs, 64)) break;
    }

    if (expectedWireBytes > 0) {
      expect(lastAcceptedMetrics).toBeDefined();
      expect(extractSumTotal(lastAcceptedMetrics!, "pwragent.federation.wire.bytes")).toBe(expectedWireBytes);
      const itemsMetric = lastAcceptedMetrics!.resourceMetrics[0].scopeMetrics[0].metrics.find(
        (m) => m.name === "pwragent.renderer.items",
      );
      const expectedItems = [...liveWindows.values()].reduce((a, b) => a + b, 0);
      expect(itemsMetric && "gauge" in itemsMetric ? Number(itemsMetric.gauge.dataPoints[0].asInt) : 0).toBe(
        expectedItems,
      );
    }

    if (expectedLogs <= 64) {
      const missing = Array.from({ length: expectedLogs }, (_, i) => i).filter(
        (seq) => !deliveredLogs.has(seq),
      );
      expect(missing).toEqual([]);
    }

    const status = exporter.status();
    if (expectedWireBytes > 0 || expectedLogs > 0) {
      expect(status.consecutiveFailures).toBe(0);
    }
    expect(status.partialRejections ?? 0).toBe(expectedPartialRejections);
    expect(JSON.stringify(status)).not.toContain("private-");
  } finally {
    exporter.dispose();
    dateNowSpy.mockRestore();
    Date.now = realDateNow;
    clock.restore();
  }
}

describe("DST State-Machine Audit: multi-signal SDK exporter", () => {
  // Pinned counterexample from seed 62544727: backward wall-clock jump after start()
  // made event_loop.stalls emit timeUnixNano < startTimeUnixNano on the next flush.
  it("clamps timestamps on event_loop.stalls and frames after a backward clock jump", () =>
    fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        replayMultiSignalDst(scheduler, [
          { kind: "clockJump", deltaMs: -6_001 },
          { kind: "frame", peer: 1, bytes: 1 },
        ]),
      ),
      { numRuns: 1 },
    ));

  it("model: preserves metrics, logs, gauges, partialSuccess, and monotonic timestamps across faults and restarts", () =>
    fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(auditOpArb, { minLength: 2, maxLength: 24, size: "max" }),
        replayMultiSignalDst,
      ),
      { numRuns: dstRunCount(12) },
    ));
});

type IdentityHubOp =
  | { kind: "startFull" }
  | { kind: "startTransientUndefined" }
  | { kind: "startBlankInvalid" }
  | { kind: "sendNowWithIdentity" }
  | { kind: "sendNowPartialUndefined" }
  | { kind: "toggleOff" }
  | { kind: "toggleOn" }
  | { kind: "stopStart" };

const identityHubOpArb: fc.Arbitrary<IdentityHubOp> = fc.oneof(
  fc.constant({ kind: "startFull" as const }),
  fc.constant({ kind: "startTransientUndefined" as const }),
  fc.constant({ kind: "startBlankInvalid" as const }),
  fc.constant({ kind: "sendNowWithIdentity" as const }),
  fc.constant({ kind: "sendNowPartialUndefined" as const }),
  fc.constant({ kind: "toggleOff" as const }),
  fc.constant({ kind: "toggleOn" as const }),
  fc.constant({ kind: "stopStart" as const }),
);

async function replayIdentityHubDst(scheduler: fc.Scheduler, ops: IdentityHubOp[]): Promise<void> {
  const fullIdentity = {
    instanceId: "pwr_secret_hub_instance",
    appVersion: "1.6.42",
    build: { kind: "development" as const, commitSha: "f32fbc4641" },
    hostName: "Harold-Mac-Mini-M4.local",
    profileName: "dev",
  };
  let seenFullIdentity = false;
  let lastMetricsAttrs: Map<string, Record<string, unknown>> | undefined;
  let otlpEnabledSetting = true;

  const hub = new Pwf3ObservabilityHub({
    env: {},
    readOtlpSettings: () => ({ enabled: otlpEnabledSetting, endpoint, intervalMs: 5_000 }),
    otlpFetch: async (url, init) => {
      const body = init?.body ?? "{}";
      expect(body).not.toContain(fullIdentity.instanceId);
      const outcome = await scheduler.schedule(Promise.resolve({ ok: true, status: 200 }), `POST ${url}`);
      if (url.endsWith("/v1/metrics")) {
        const parsed = JSON.parse(body) as OtlpMetricsPayload;
        const attrs = parsed.resourceMetrics[0]?.resource.attributes ?? [];
        lastMetricsAttrs = new Map(attrs.map((a) => [a.key, a.value as Record<string, unknown>]));
      }
      return outcome;
    },
  });

  try {
    hub.start({ profileName: "dev" });
    for (const op of ops) {
      if (op.kind === "startFull") {
        seenFullIdentity = true;
        hub.start(fullIdentity);
      } else if (op.kind === "startTransientUndefined") {
        // Simulates collectFederationHostInfo() failing transiently on restart.
        hub.start({
          appVersion: undefined,
          build: undefined,
          hostName: undefined,
          profileName: "dev",
        });
      } else if (op.kind === "startBlankInvalid") {
        hub.start({
          instanceId: "   ",
          appVersion: "   ",
          build: { kind: "bogus" } as unknown as { kind: "packaged" },
          hostName: "   ",
          profileName: "   ",
        });
      } else if (op.kind === "sendNowWithIdentity") {
        seenFullIdentity = true;
        let done = false;
        const p = hub.configureOtlp({ flushNow: true }, fullIdentity).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await p;
      } else if (op.kind === "sendNowPartialUndefined") {
        let done = false;
        const p = hub.configureOtlp(
          { flushNow: true },
          { appVersion: undefined, build: undefined, hostName: undefined, profileName: "dev" },
        ).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await p;
      } else if (op.kind === "toggleOff") {
        otlpEnabledSetting = false;
        hub.refreshOtlpSettings();
      } else if (op.kind === "toggleOn") {
        otlpEnabledSetting = true;
        hub.refreshOtlpSettings();
      } else if (op.kind === "stopStart") {
        hub.stop();
        hub.start({
          appVersion: undefined,
          build: undefined,
          hostName: undefined,
          profileName: "dev",
        });
      }
    }

    // Ensure OTLP is on and perform a final Send Now to verify converged resource identity.
    otlpEnabledSetting = true;
    hub.refreshOtlpSettings();
    hub.recordRefusal({ reason: "rate_limited" });
    let flushDone = false;
    const finalFlush = hub.configureOtlp({ flushNow: true }).finally(() => {
      flushDone = true;
    });
    await drainSchedulerUntil(scheduler, () => flushDone);
    const finalStatus = await finalFlush;

    expect(lastMetricsAttrs).toBeDefined();
    expect(lastMetricsAttrs!.get("pwragent.profile")).toEqual({ stringValue: "dev" });
    if (seenFullIdentity) {
      expect(finalStatus.ok && finalStatus.data.localInstanceId).toBe(fullIdentity.instanceId);
      expect(lastMetricsAttrs!.get("service.version")).toEqual({ stringValue: "1.6.42" });
      expect(lastMetricsAttrs!.get("host.name")).toEqual({ stringValue: "Harold-Mac-Mini-M4.local" });
      expect(lastMetricsAttrs!.get("pwragent.build.kind")).toEqual({ stringValue: "development" });
      expect(lastMetricsAttrs!.get("deployment.environment.name")).toEqual({ stringValue: "development" });
      expect(lastMetricsAttrs!.get("service.instance.id")).toMatchObject({
        stringValue: expect.stringMatching(/^harold-mac-mini-m4:dev:[a-f0-9]{8}$/),
      });
    }
  } finally {
    hub.stop();
    await hub.configureOtlp({ otlpEnabled: false });
  }
}

describe("DST State-Machine Audit: Pwf3ObservabilityHub resource identity propagation", () => {
  it("propagates identity learned during read-only Send now and survives transient undefined or blank restarts", () =>
    fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        replayIdentityHubDst(scheduler, [
          { kind: "sendNowWithIdentity" },
          { kind: "startTransientUndefined" },
          { kind: "startBlankInvalid" },
          { kind: "toggleOff" },
          { kind: "toggleOn" },
        ]),
      ),
      { numRuns: 1 },
    ));

  it("model: preserves host, profile, version, and build monotonically across hub restarts and toggles", () =>
    fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(identityHubOpArb, { minLength: 2, maxLength: 16, size: "max" }),
        replayIdentityHubDst,
      ),
      { numRuns: dstRunCount(10) },
    ));
});
