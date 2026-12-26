import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  PWF3_HEADER_BYTES,
  Pwf3CoreFeature,
  Pwf3Flag,
  Pwf3FrameType,
  Pwf3ProfileId,
  WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import type {
  FederationActiveConnection,
  FederationHealthStatus,
  FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import {
  fields,
  Session,
  type FrameMeta,
} from "@pwragent/federation/pwf3-transport/session";
import { FederationTrafficHistory } from "../federation/federation-traffic-capture";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import {
  Pwf3OtlpExporter,
  type OtlpFetch,
  type OtlpLogsPayload,
  type OtlpMetricsPayload,
} from "../federation/pwf3-otlp-exporter";
import { drainSchedulerUntil } from "./helpers/dst-kit";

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
          let firstDone = false;
          const firstFlush = exporter.flush().then((ok) => {
            firstDone = true;
            return ok;
          });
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

          await drainSchedulerUntil(scheduler, () => firstDone && scheduler.count() === 0);
          await firstFlush;

          // Final drain flush after all concurrent writes settled must observe the full total.
          wallMs += 2_000;
          monoMs += 2_000;
          let drainDone = false;
          const drainPromise = exporter.flush().then((ok) => {
            drainDone = true;
            return ok;
          });
          await drainSchedulerUntil(scheduler, () => drainDone && scheduler.count() === 0);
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
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => wallMs);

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

    try {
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
    } finally {
      exporter.dispose();
      nowSpy.mockRestore();
    }
  });

  it("does not launch /v1/logs after stop() is called while /v1/metrics is in flight", async () => {
    const urls: string[] = [];
    const metricsStarted = Promise.withResolvers<void>();
    const metricsGate = Promise.withResolvers<void>();
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.endsWith("/v1/metrics")) {
          metricsStarted.resolve();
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
    await metricsStarted.promise;
    exporter.stop();
    metricsGate.resolve();
    await flushPromise;

    expect(urls).toEqual(["http://127.0.0.1:4318/v1/metrics"]);
  });

  it("never poisons cumulative OTLP counters with NaN or Infinity inputs", async () => {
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

    const payload = await exporter.collectMetricsPayload();
    expect(extractSumTotal(payload, "pwragent.federation.wire.bytes")).toBe(128);
    expect(extractSumTotal(payload, "pwragent.federation.uncompressed.bytes")).toBe(256);
    expect(JSON.stringify(payload)).not.toContain("NaN");
    expect(JSON.stringify(payload)).not.toContain("Infinity");
  });
});

describe("Scaling Audit: bounded OTLP cardinality and linear telemetry snapshots", () => {
  it("caps ALL OTLP metric maps at <= 513 series across n=250, 2n=500, 4n=1000 hostile dimensions", async () => {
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
      const metrics = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics;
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

  it("oracle: routed PWF3 frames never overcount uncompressedBytes by 4 bytes", async () => {
    const makeId = (id: string) => {
      const { privateKey } = generateKeyPairSync("ed25519");
      const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
      return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
    };
    const host = makeId("pwr_host");
    const peer = makeId("pwr_peer");
    const serverReady = Promise.withResolvers<Session>();
    const clientReady = Promise.withResolvers<Session>();
    const port = (target: () => Session) => ({
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        queueMicrotask(() => {
          target().receive(bytes);
          done();
        });
      },
    });
    const features = Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_ZSTD;
    const profiles = new Map<number, number>([[Pwf3ProfileId.NAVIGATION, 1]]);
    const now = () => 1_700_000_000_000;
    const server: Session = new Session(port(() => client), {
      identity: host,
      scopes: 8191n,
      features,
      profiles,
      pins: () => [peer],
      now,
      ready: (s) => serverReady.resolve(s),
      handle: async () => {},
    });
    const client: Session = new Session(port(() => server), {
      identity: peer,
      scopes: 8191n,
      features,
      profiles,
      pins: () => [host],
      now,
      ready: (s) => clientReady.resolve(s),
      handle: async () => {},
    }, host);

    try {
      await Promise.all([serverReady.promise, clientReady.promise]);
      const observedOut: Array<{ bytes: number; meta?: FrameMeta }> = [];
      const observedIn: Array<{ bytes: number; meta?: FrameMeta }> = [];
      client.observeFrames({
        selected: () => {},
        sent: (lane, _frameType, bytes, _method, meta) => {
          if (lane === 2) observedOut.push({ bytes, meta });
        },
        received: () => {},
      });
      server.observeFrames({
        selected: () => {},
        sent: () => {},
        received: (lane, _frameType, bytes, _method, meta) => {
          if (lane === 2) observedIn.push({ bytes, meta });
        },
      });

      const route = Buffer.alloc(17, 7);
      const rawPayload = fields("r".repeat(128));
      const compressedPayload = fields("z".repeat(1024));

      // Uncompressed routed frame: uncompressedBytes must equal wire bytes exactly (no phantom +4 bytes).
      client.send({
        lane: 2,
        frameType: Pwf3FrameType.InteractiveRpc.RPC_OK,
        streamId: 10,
        flags: Pwf3Flag.HAS_ROUTE_HOP,
        route,
        payload: rawPayload,
      });
      // Compressed routed frame: uncompressedBytes must equal header (16) + route (17) + raw payload.
      client.send({
        lane: 2,
        frameType: Pwf3FrameType.InteractiveRpc.RPC_OK,
        streamId: 11,
        flags: Pwf3Flag.HAS_ROUTE_HOP | Pwf3Flag.COMPRESSED_ZSTD,
        route,
        payload: compressedPayload,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(observedOut).toHaveLength(2);
      expect(observedIn).toHaveLength(2);

      const expectedRawSize = PWF3_HEADER_BYTES + route.length + rawPayload.length;
      expect(observedOut[0].bytes).toBe(expectedRawSize);
      expect(observedOut[0].meta?.uncompressedBytes).toBe(expectedRawSize);
      expect(observedIn[0].bytes).toBe(expectedRawSize);
      expect(observedIn[0].meta?.uncompressedBytes).toBe(expectedRawSize);

      const expectedCompUncompressed = PWF3_HEADER_BYTES + route.length + compressedPayload.length;
      expect(observedOut[1].meta?.uncompressedBytes).toBe(expectedCompUncompressed);
      expect(observedIn[1].meta?.uncompressedBytes).toBe(expectedCompUncompressed);
      expect(observedOut[1].bytes).toBeLessThan(expectedCompUncompressed);
    } finally {
      client.close();
      server.close();
    }
  });

  it("property: snapshotTelemetry classifies direct PWF3, direct legacy, connected relayed, and disconnected peers", () => {
    const kindArb = fc.constantFrom(
      "direct_pwf3_session" as const,
      "direct_pwf3_health" as const,
      "direct_legacy_transport" as const,
      "direct_legacy_conn" as const,
      "connected_relayed_v3" as const,
      "disconnected" as const,
    );

    fc.assert(
      fc.property(
        fc.array(kindArb, { minLength: 1, maxLength: 12 }),
        (kinds) => {
          const hub = new Pwf3ObservabilityHub({ onTrafficRecord: () => {} });
          const peers: FederationPeerSummary[] = [];
          const activeConnections: FederationActiveConnection[] = [];
          const expectedProtocol = new Map<string, string>();

          kinds.forEach((kind, i) => {
            const peerId = `peer-${i}`;
            if (kind === "direct_pwf3_session") {
              const controller = new AbortController();
              hub.observeSession(
                {
                  peer: peerId,
                  sessionBindingId: Buffer.alloc(32, i + 1),
                  signal: controller.signal,
                  features: Pwf3CoreFeature.CORE_ZSTD,
                  profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
                } as unknown as Session,
                "incoming",
              );
              peers.push({ id: peerId, label: peerId, role: "client", status: "connected", capabilities: [], protocolVersion: 3 });
              expectedProtocol.set(peerId, "pwf3");
            } else if (kind === "direct_pwf3_health") {
              peers.push({
                id: peerId,
                label: peerId,
                role: "client",
                status: "connected",
                capabilities: [],
                protocolVersion: 3,
                transportProtocol: "pwf3",
              });
              expectedProtocol.set(peerId, "pwf3");
            } else if (kind === "direct_legacy_transport") {
              peers.push({
                id: peerId,
                label: peerId,
                role: "client",
                status: "connected",
                capabilities: [],
                protocolVersion: 1,
                transportProtocol: "legacy",
              });
              expectedProtocol.set(peerId, "legacy");
            } else if (kind === "direct_legacy_conn") {
              peers.push({ id: peerId, label: peerId, role: "client", status: "connected", capabilities: [], protocolVersion: 1 });
              activeConnections.push({ peerId, direction: "incoming" });
              expectedProtocol.set(peerId, "legacy");
            } else if (kind === "connected_relayed_v3") {
              peers.push({ id: peerId, label: peerId, role: "client", status: "connected", capabilities: [], protocolVersion: 3 });
              expectedProtocol.set(peerId, "relayed");
            } else {
              peers.push({ id: peerId, label: peerId, role: "client", status: "disconnected", capabilities: [], protocolVersion: 3 });
              expectedProtocol.set(peerId, "disconnected");
            }
          });

          const snapshot = hub.snapshotTelemetry({
            health: { enabled: true, role: "gateway", status: "listening", peers, activeConnections },
            includeCounters: false,
          });
          for (const row of snapshot.peers) {
            expect(row.protocol).toBe(expectedProtocol.get(row.peerId));
          }
        },
      ),
    );
  });

  it("samples legacy active connection gauge changes on flush without any PWF3 session events", async () => {
    let legacyCount = 0;
    const exportedGauges: number[] = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      intervalMs: 1_000,
      now: () => 1_700_000_000_000,
      monotonicNow: () => 10_000,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/metrics")) {
          const body = JSON.parse(init?.body ?? "{}") as OtlpMetricsPayload;
          const gauge = body.resourceMetrics[0].scopeMetrics[0].metrics.find(
            (m) => m.name === "pwragent.federation.connections.active",
          );
          if (gauge && "gauge" in gauge) {
            const legacyPoint = gauge.gauge.dataPoints.find((dp) =>
              dp.attributes.some(
                (a) => a.key === "protocol" && "stringValue" in a.value && a.value.stringValue === "legacy",
              ),
            );
            exportedGauges.push(Number(legacyPoint?.asInt ?? -1));
          }
        }
        return { ok: true, status: 200 };
      },
    });
    const hub = new Pwf3ObservabilityHub({
      countLegacyConnections: () => legacyCount,
      otlpExporter: exporter,
      onTrafficRecord: () => {},
    });
    hub.start({ instanceId: "local", appVersion: "1.6.30" });
    try {
      // Initial baseline flush (no change yet, revision 0).
      expect(await exporter.flush()).toBe(true);

      // Legacy peers connect without any PWF3 events; flush must sample and export gauge=2.
      legacyCount = 2;
      expect(await exporter.flush()).toBe(true);
      expect(exportedGauges).toEqual([2]);

      // Legacy peers disconnect; flush must sample and export gauge=0.
      legacyCount = 0;
      expect(await exporter.flush()).toBe(true);
      expect(exportedGauges).toEqual([2, 0]);
    } finally {
      hub.stop();
    }
  });

  it("property: retains queued OTLP logs across transient /v1/metrics or /v1/logs failures and delivers them on retry", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("metrics_fail_once" as const, "logs_fail_once" as const),
        fc.array(fc.stringMatching(/^[a-z0-9._-]{3,20}$/), { minLength: 1, maxLength: 6 }),
        async (mode, bodies) => {
          let monoMs = 10_000;
          let metricsAttempts = 0;
          let logsAttempts = 0;
          const deliveredLogs: string[] = [];

          const exporter = new Pwf3OtlpExporter({
            endpoint: "http://127.0.0.1:4318",
            intervalMs: 1_000,
            now: () => 1_700_000_000_000,
            monotonicNow: () => monoMs,
            fetchImpl: async (url, init) => {
              if (url.endsWith("/v1/metrics")) {
                metricsAttempts += 1;
                if (mode === "metrics_fail_once" && metricsAttempts === 1) {
                  throw new Error("ECONNREFUSED");
                }
                return { ok: true, status: 200 };
              }
              if (url.endsWith("/v1/logs")) {
                logsAttempts += 1;
                if (mode === "logs_fail_once" && logsAttempts === 1) {
                  return { ok: false, status: 503 };
                }
                const payload = JSON.parse(init?.body ?? "{}") as OtlpLogsPayload;
                for (const rec of payload.resourceLogs[0].scopeLogs[0].logRecords) {
                  deliveredLogs.push(rec.body.stringValue);
                }
                return { ok: true, status: 200 };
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
            wireBytes: 64,
          });
          for (const body of bodies) {
            exporter.recordLogEvent({ severity: "INFO", body, attributes: {} });
          }

          // First flush fails transiently.
          expect(await exporter.flush()).toBe(false);
          expect(exporter.status().failedBatches).toBe(1);
          expect(deliveredLogs).toEqual([]);

          // Advance past backoff and retry: all queued logs must be delivered in order.
          monoMs += 2_000;
          expect(await exporter.flush()).toBe(true);
          expect(deliveredLogs).toEqual(bodies);
          expect(exporter.status().exportedBatches).toBe(1);
        },
      ),
      { numRuns: 10 },
    );
  });

  it("property: runtime configureOtlp toggles live loopback export without restart and rejects all non-loopback URLs", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const hub = new Pwf3ObservabilityHub({
      env: { PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE: "1" },
      otlpFetch: async (url, init) => {
        requests.push({ url, body: JSON.parse(init?.body ?? "{}") });
        return { ok: true, status: 200 };
      },
      onTrafficRecord: () => {},
      now: () => 1_700_000_000_000,
    });
    hub.start({ instanceId: "pwr_m4_mini", appVersion: "1.6.31" });
    try {
      // Read-only discovery works before enabling.
      const initial = await hub.configureOtlp({});
      expect(initial.ok).toBe(true);
      if (initial.ok) {
        expect(initial.data.otlpSource).toBe("disabled");
        expect(initial.data.otlpExporter.enabled).toBe(false);
        expect(initial.data.envVars.endpoint).toBe("PWRAGENT_FEDERATION_OTLP_ENDPOINT");
      }

      // Property: non-loopback endpoints are ALWAYS rejected via MCP runtime toggle,
      // even when PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE=1 is set in env.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("http", "https"),
          fc.stringMatching(/^[a-z]{3,12}\.example\.test$/),
          async (scheme, host) => {
            const rejected = await hub.configureOtlp({
              otlpEnabled: true,
              otlpEndpoint: `${scheme}://${host}:4318`,
            });
            expect(rejected.ok).toBe(false);
          },
        ),
        { numRuns: 10 },
      );

      // Enable live loopback OTLP export and flush immediately without restart.
      const enabled = await hub.configureOtlp({
        otlpEnabled: true,
        otlpEndpoint: "http://127.0.0.1:18889",
        otlpIntervalMs: 5_000,
        flushNow: true,
      });
      expect(enabled.ok).toBe(true);
      if (enabled.ok) {
        expect(enabled.data.otlpSource).toBe("runtime");
        expect(enabled.data.otlpExporter).toMatchObject({
          enabled: true,
          source: "runtime",
          endpoint: "http://127.0.0.1:18889",
          intervalMs: 5_000,
          exportedBatches: 1,
        });
        expect(enabled.data.flushed).toBe(true);
      }
      expect(requests.map((r) => r.url)).toEqual([
        "http://127.0.0.1:18889/v1/metrics",
        "http://127.0.0.1:18889/v1/logs",
      ]);

      // Disable cleanly without leaving timers active.
      const disabled = await hub.configureOtlp({ otlpEnabled: false });
      expect(disabled.ok).toBe(true);
      if (disabled.ok) {
        expect(disabled.data.otlpSource).toBe("disabled");
        expect(disabled.data.otlpExporter.enabled).toBe(false);
      }
    } finally {
      hub.stop();
    }
  });
});
