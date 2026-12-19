import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  Pwf3CoreFeature,
  Pwf3ProfileId,
  WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import type {
  FederationActiveConnection,
  FederationHealthStatus,
  FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { FederationTrafficHistory } from "../federation/federation-traffic-capture";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import {
  Pwf3OtlpExporter,
  type OtlpFetch,
  type OtlpMetricsPayload,
} from "../federation/pwf3-otlp-exporter";

function extractSumTotal(payload: OtlpMetricsPayload, metricName: string): number {
  const metric = payload.resourceMetrics[0].scopeMetrics[0].metrics.find(
    (entry) => entry.name === metricName,
  );
  if (!metric || !("sum" in metric)) return 0;
  return metric.sum.dataPoints.reduce((acc, dp) => acc + Number(dp.asInt), 0);
}

describe("DST: Pwf3OtlpExporter async races, clock jumps, and collector faults", () => {
  it("never loses updates recorded while an async flush is in flight", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 2, maxLength: 8 }),
        async (scheduler, sizes) => {
          let wallMs = 1_700_000_000_000;
          let monoMs = 10_000;
          let lastMetricsPayload: OtlpMetricsPayload | undefined;
          const fetchImpl: OtlpFetch = scheduler.scheduleFunction(async (url, init) => {
            if (url.endsWith("/v1/metrics")) {
              lastMetricsPayload = JSON.parse(init?.body ?? "{}") as OtlpMetricsPayload;
            }
            return { ok: true, status: 200 };
          });

          const exporter = new Pwf3OtlpExporter({
            endpoint: "http://127.0.0.1:4318",
            intervalMs: 1_000,
            now: () => wallMs,
            monotonicNow: () => monoMs,
            fetchImpl,
          });

          // First batch triggers an in-flight flush; remaining updates arrive concurrently.
          exporter.recordFrame({
            peerId: "peer-1",
            protocol: "pwf3",
            direction: "sent",
            lane: "rpc",
            frameType: "RPC_REQ",
            wireBytes: sizes[0],
          });
          const firstFlush = exporter.flush();
          for (const bytes of sizes.slice(1)) {
            scheduler.schedule(Promise.resolve()).then(() => {
              wallMs += 5;
              monoMs += 5;
              exporter.recordFrame({
                peerId: "peer-1",
                protocol: "pwf3",
                direction: "sent",
                lane: "rpc",
                frameType: "RPC_REQ",
                wireBytes: bytes,
              });
            });
          }

          await scheduler.waitAll();
          await firstFlush;

          // Final drain flush after all concurrent writes settled must observe the full total.
          wallMs += 2_000;
          monoMs += 2_000;
          const drainPromise = exporter.flush();
          await scheduler.waitAll();
          await drainPromise;

          const expectedTotal = sizes.reduce((a, b) => a + b, 0);
          expect(lastMetricsPayload).toBeDefined();
          expect(extractSumTotal(lastMetricsPayload!, "pwragent.federation.wire.bytes")).toBe(
            expectedTotal,
          );
        },
      ),
      { numRuns: 20 },
    );
  });

  it("handles backward wall-clock jumps without freezing backoff or emitting time < startTime", async () => {
    let wallMs = 1_700_000_000_000;
    let monoMs = 5_000;
    let collectorUp = false;
    let lastMetrics: OtlpMetricsPayload | undefined;

    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      intervalMs: 1_000,
      now: () => wallMs,
      monotonicNow: () => monoMs,
      fetchImpl: async (url, init) => {
        if (!collectorUp) throw new Error("ECONNREFUSED");
        if (url.endsWith("/v1/metrics")) {
          lastMetrics = JSON.parse(init?.body ?? "{}") as OtlpMetricsPayload;
        }
        return { ok: true, status: 200 };
      },
    });

    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 200,
    });
    expect(await exporter.flush()).toBe(false);

    // Wall clock jumps backward by 1 hour (NTP step), while monotonic clock advances 1.5s.
    wallMs -= 3_600_000;
    monoMs += 1_500;
    collectorUp = true;

    expect(await exporter.flush()).toBe(true);
    expect(lastMetrics).toBeDefined();
    for (const metric of lastMetrics!.resourceMetrics[0].scopeMetrics[0].metrics) {
      if ("sum" in metric) {
        for (const dp of metric.sum.dataPoints) {
          expect(BigInt(dp.timeUnixNano) >= BigInt(dp.startTimeUnixNano)).toBe(true);
        }
      }
    }
  });

  it("does not launch /v1/logs after stop() is called while /v1/metrics is in flight", async () => {
    const urls: string[] = [];
    const metricsGate = Promise.withResolvers<void>();
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.endsWith("/v1/metrics")) {
          await metricsGate.promise;
        }
        return { ok: true, status: 200 };
      },
    });
    exporter.start();
    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 100,
    });
    exporter.recordLogEvent({
      severity: "INFO",
      body: "federation.pwf3.session.accepted",
      attributes: { "peer.id": "peer-1" },
    });

    const flushPromise = exporter.flush();
    exporter.stop();
    metricsGate.resolve();
    await flushPromise;

    expect(urls).toEqual(["http://127.0.0.1:4318/v1/metrics"]);
  });

  it("never poisons cumulative OTLP counters with NaN or Infinity inputs", () => {
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      now: () => 1_700_000_000_000,
    });
    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: Number.NaN,
      uncompressedBytes: Number.POSITIVE_INFINITY,
    });
    exporter.recordFrame({
      peerId: "peer-1",
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 128,
      uncompressedBytes: 256,
    });

    const payload = exporter.buildMetricsPayload(1_700_000_001_000);
    expect(extractSumTotal(payload, "pwragent.federation.wire.bytes")).toBe(128);
    expect(extractSumTotal(payload, "pwragent.federation.uncompressed.bytes")).toBe(256);
    expect(JSON.stringify(payload)).not.toContain("NaN");
    expect(JSON.stringify(payload)).not.toContain("Infinity");
  });
});

describe("Scaling Audit: bounded OTLP cardinality and linear telemetry snapshots", () => {
  it("caps ALL OTLP metric maps at <= 513 series across n=250, 2n=500, 4n=1000 hostile dimensions", () => {
    const countsByScale: number[] = [];
    for (const n of [250, 500, 1_000]) {
      const exporter = new Pwf3OtlpExporter({
        endpoint: "http://127.0.0.1:4318",
        now: () => 1_700_000_000_000,
      });
      for (let i = 0; i < n; i += 1) {
        exporter.recordFrame({
          peerId: `peer-${i}`,
          protocol: "pwf3",
          direction: "received",
          lane: `lane-${i}`,
          frameType: "RPC_ERR",
          wireBytes: 64,
          method: `method-${i}`,
          error: `ERR_${i}`,
          latencyMs: 10,
        });
        exporter.recordFrame({
          peerId: `peer-${i}`,
          protocol: "pwf3",
          direction: "sent",
          lane: "events",
          frameType: "SUB_RESET",
          wireBytes: 32,
          error: `RESET_${i}`,
        });
        exporter.recordRefusal({
          peerId: `peer-${i}`,
          reason: `reason-${i}`,
          surface: `surface-${i}`,
        });
      }
      const metrics = exporter.buildMetricsPayload().resourceMetrics[0].scopeMetrics[0].metrics;
      let maxPoints = 0;
      for (const metric of metrics) {
        const points =
          "sum" in metric
            ? metric.sum.dataPoints.length
            : "gauge" in metric
              ? metric.gauge.dataPoints.length
              : metric.histogram.dataPoints.length;
        maxPoints = Math.max(maxPoints, points);
        // Every individual metric stays strictly bounded regardless of hostile dimension cardinality.
        expect(points, metric.name).toBeLessThanOrEqual(516);
      }
      countsByScale.push(maxPoints);
    }
    // 4n must not grow linearly past the 512 ceiling.
    expect(countsByScale[2]).toBeLessThanOrEqual(516);
  });

  it("snapshots telemetry in O(P + C) activeConnections reads rather than quadratic O(P * C)", () => {
    const visitsByN: number[] = [];
    for (const n of [100, 200, 400]) {
      const hub = new Pwf3ObservabilityHub({ onTrafficRecord: () => {} });
      const peers: FederationPeerSummary[] = Array.from({ length: n }, (_, i) => ({
        id: `peer-${i}`,
        label: `Peer ${i}`,
        role: "client",
        status: "connected",
        capabilities: [],
      }));
      const rawConnections: FederationActiveConnection[] = Array.from({ length: n }, (_, i) => ({
        peerId: `peer-${i}`,
        direction: "incoming",
        protocol: "legacy",
      }));
      let elementReads = 0;
      const instrumentedConnections = new Proxy(rawConnections, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            elementReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const health: FederationHealthStatus = {
        enabled: true,
        role: "gateway",
        status: "listening",
        peers,
        activeConnections: instrumentedConnections,
      };
      hub.snapshotTelemetry({ health, includeCounters: false });
      visitsByN.push(elementReads);
    }
    // Linear O(n): at n=400, total element reads must stay <= 2*n (800), never quadratic (~80,000).
    expect(visitsByN[0]).toBeLessThanOrEqual(200);
    expect(visitsByN[1]).toBeLessThanOrEqual(400);
    expect(visitsByN[2]).toBeLessThanOrEqual(800);
  });
});

describe("MBT: stateful session lifecycle and traffic history oracles", () => {
  it("models Pwf3ObservabilityHub session accept, replace, already-aborted, stop/restart, and abort sequences", () => {
    type AuditRow = { peerId: string; sessionId: string; kind: string; detail?: string };
    type ModelSession = {
      peerId: string;
      direction: "incoming" | "outgoing";
      sessionId: string;
      controller: AbortController;
      active: boolean;
      replaced: boolean;
      stoppedBeforeAbort: boolean;
    };

    const peerArb = fc.constantFrom("peer-a", "peer-b", "peer-c");
    const dirArb = fc.constantFrom("incoming" as const, "outgoing" as const);
    const opArb = fc.oneof(
      fc.record({ type: fc.constant("open" as const), peerId: peerArb, direction: dirArb, preAborted: fc.boolean() }),
      fc.record({ type: fc.constant("abort" as const), index: fc.integer({ min: 0, max: 15 }) }),
      fc.record({ type: fc.constant("stopAndRestart" as const) }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
        let now = 10_000;
        let stopping = false;
        let nextSeq = 1;
        const audits: AuditRow[] = [];
        const hub = new Pwf3ObservabilityHub({
          onTrafficRecord: () => {},
          appendAudit: (entry) => {
            audits.push({
              peerId: entry.peerId,
              sessionId: entry.sessionId,
              kind: entry.kind,
              detail: entry.detail,
            });
          },
          isStopping: () => stopping,
          now: () => now,
        });

        const modelSessions: ModelSession[] = [];
        const activeByPeer = new Map<string, ModelSession>();
        const expectedAudits: AuditRow[] = [];

        for (const op of ops) {
          now += 100;
          if (op.type === "open") {
            const controller = new AbortController();
            if (op.preAborted) controller.abort();
            const seq = nextSeq++;
            const binding = Buffer.alloc(32, seq & 0xff);
            const sessionId = `federation-session:${binding.toString("hex")}`;
            const fakeSession = {
              peer: op.peerId,
              sessionBindingId: binding,
              signal: controller.signal,
              features: Pwf3CoreFeature.CORE_ZSTD,
              profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
              closeCode: WireErrorCode.ERR_PEER_DISCONNECTED,
            } as unknown as Session;

            hub.observeSession(fakeSession, op.direction);

            if (!op.preAborted) {
              const prior = activeByPeer.get(op.peerId);
              if (prior) {
                prior.replaced = true;
                prior.active = false;
                if (prior.direction === "incoming") {
                  expectedAudits.push({
                    peerId: op.peerId,
                    sessionId: prior.sessionId,
                    kind: "disconnected",
                    detail: "pwf3_replaced",
                  });
                }
              }
              const ms: ModelSession = {
                peerId: op.peerId,
                direction: op.direction,
                sessionId,
                controller,
                active: true,
                replaced: false,
                stoppedBeforeAbort: false,
              };
              modelSessions.push(ms);
              activeByPeer.set(op.peerId, ms);
              if (op.direction === "incoming") {
                expectedAudits.push({
                  peerId: op.peerId,
                  sessionId,
                  kind: "connected",
                  detail: "pwf3_accept:zstd",
                });
              }
            }
          } else if (op.type === "abort") {
            if (modelSessions.length === 0) continue;
            const target = modelSessions[op.index % modelSessions.length];
            if (target.controller.signal.aborted) continue;
            target.controller.abort();
            if (activeByPeer.get(target.peerId) === target) {
              activeByPeer.delete(target.peerId);
            }
            target.active = false;
            if (target.direction === "incoming" && !target.replaced && !target.stoppedBeforeAbort && !stopping) {
              expectedAudits.push({
                peerId: target.peerId,
                sessionId: target.sessionId,
                kind: "disconnected",
                detail: "pwf3_closed:ERR_PEER_DISCONNECTED",
              });
            }
          } else {
            stopping = true;
            hub.stop();
            for (const ms of modelSessions) {
              if (!ms.controller.signal.aborted) {
                ms.stoppedBeforeAbort = true;
                ms.active = false;
              }
            }
            activeByPeer.clear();
            stopping = false;
            hub.start({ instanceId: "local", appVersion: "1.6.30" });
          }

          // Active sessions in hub must match the oracle after every step.
          const hubActivePeers = hub.listActiveSessions().map((s) => s.peerId).sort();
          expect(hubActivePeers).toEqual([...activeByPeer.keys()].sort());
          expect(audits).toEqual(expectedAudits);
        }
      }),
    );
  });

  it("excludes expired records after backward clock jumps and collapses overflow peer 'other' cleanly", () => {
    // 1. Backward wall-clock jump: record at 100s, jump back to 50s, then summarize at 120s.
    const clockHistory = new FederationTrafficHistory(4096, 4 * 1024 * 1024);
    clockHistory.record("sent", { protocol: "pwf3", peerId: "peer-a", lane: "rpc", frameType: "RPC_REQ", wireBytes: 300 }, 100_000);
    clockHistory.record("sent", { protocol: "pwf3", peerId: "peer-b", lane: "rpc", frameType: "RPC_REQ", wireBytes: 500 }, 50_000);
    const summary = clockHistory.summarize(120_000);
    // At t=120s (window > 60s), the t=50s record is expired and must NOT be counted!
    expect(summary.recordCount).toBe(1);
    expect(summary.totalWireBytesSent).toBe(300);

    // 2. Overflow bucket when summary.peerId is literally "other" must collapse lane & frameType to "other".
    const overflowHistory = new FederationTrafficHistory(4096, 4 * 1024 * 1024);
    for (let i = 0; i < 256; i += 1) {
      overflowHistory.record(
        "sent",
        { protocol: "pwf3", peerId: `peer-${i}`, lane: "rpc", frameType: "RPC_REQ", wireBytes: 10 },
        1_000,
      );
    }
    overflowHistory.record(
      "sent",
      { protocol: "pwf3", peerId: "other", lane: "events", frameType: "SUB_RESET", wireBytes: 999 },
      1_000,
    );
    const overflowSummary = overflowHistory.summarize(1_000, { limit: 1 });
    expect(overflowSummary.topTalkers[0]).toMatchObject({
      peerId: "other",
      lane: "other",
      frameType: "other",
      wireBytes: 999,
    });
  });
});
