import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import { Pwf3OtlpExporter, type OtlpMetricsPayload } from "../federation/pwf3-otlp-exporter";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const endpoint = "http://127.0.0.1:4318";

function gauge(body: string, name: string) {
  const payload = JSON.parse(body) as OtlpMetricsPayload;
  const metric = payload.resourceMetrics[0].scopeMetrics[0].metrics.find(m => m.name === name);
  if (!metric || !("gauge" in metric)) throw new Error("missing gauge");
  return metric.gauge.dataPoints.map(point => Number(point.asInt));
}

it("samples the current connection counts once per flush across reconnects and stale closes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 2, maxLength: 12 }),
    async peers => {
      const counts: number[][] = [];
      let reads = 0;
      const exporter = new Pwf3OtlpExporter({
        endpoint,
        fetchImpl: async (url, init) => {
          if (url.endsWith("/metrics")) counts.push(gauge(init?.body ?? "", "pwragent.federation.connections.active"));
          return { ok: true, status: 200 };
        },
      });
      const hub = new Pwf3ObservabilityHub({
        otlpExporter: exporter,
        countLegacyConnections: () => { reads++; return peers.length; },
      });
      const live = new Map<number, AbortController>();
      for (const peer of peers) {
        const prior = live.get(peer);
        const next = new AbortController();
        live.set(peer, next);
        hub.observeSession({
          peer: String(peer), signal: next.signal, sessionBindingId: Buffer.alloc(32),
          features: 0, profiles: new Map(),
        } as unknown as Session, "outgoing");
        prior?.abort();
      }
      await exporter.flush();
      expect(counts).toEqual([[live.size, peers.length]]);
      expect(reads).toBe(1);
    },
  ), { numRuns: dstRunCount(8), examples: [[[0, 0]]] });
});

it("retries the highest unacknowledged lag across collector failure and overlapping heartbeats", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 1500 }),
    fc.integer({ min: 0, max: 1500 }), async (scheduler, initial, concurrent) => {
      const clock = createSimulatedClock();
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      let mono = 0;
      const peaks: number[] = [];
      const exporter = new Pwf3OtlpExporter({
        endpoint, monotonicNow: () => mono, now: clock.now,
        fetchImpl: async (_url, init) => {
          peaks.push(gauge(init?.body ?? "", "pwragent.event_loop.lag")[0]);
          return scheduler.schedule(Promise.resolve({ ok: peaks.length > 1, status: peaks.length > 1 ? 200 : 503 }));
        },
      });
      const beat = (lag: number) => {
        mono += 1000 + lag;
        vi.advanceTimersByTime(1000);
      };
      try {
        exporter.start();
        beat(initial);
        const first = exporter.flush();
        const update = scheduler.schedule(Promise.resolve()).then(() => {
          clock.jump(-5000);
          beat(concurrent);
        });
        let done = false;
        const pending = Promise.all([first, update]).then(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await pending;
        mono += 200_000;
        clock.advance(200_000);
        done = false;
        const retry = exporter.flush().then(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await retry;
        expect(peaks).toEqual([initial, Math.max(initial, concurrent)]);
      } finally {
        exporter.stop();
        vi.useRealTimers();
        clock.restore();
      }
    }), { numRuns: dstRunCount(8), examples: [[fc.schedulerFor([1, 2, 3]), 1, 0]] });
});

it("does not rebuild unchanged cumulative metrics for log-only flushes", async () => {
  const requests: string[] = [];
  const exporter = new Pwf3OtlpExporter({
    endpoint,
    fetchImpl: async url => { requests.push(url); return { ok: true, status: 200 }; },
  });
  exporter.recordOperation("sqlite.commit", 15, "ok");
  await exporter.flush();
  exporter.recordLogEvent({ severity: "INFO", body: "connected", attributes: {} });
  await exporter.flush();
  expect(requests.map(url => new URL(url).pathname)).toEqual(["/v1/metrics", "/v1/traces", "/v1/logs"]);
});
