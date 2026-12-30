import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const endpoint = "http://127.0.0.1:4318";

it("shares the owner's byte measurement across coalesced navigation callers", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint });
  const store = new NavigationQueryStore();
  const pool = new NavigationQueryPool();
  const request = { protocol: 2, consumer: "main-sidebar", pageSize: 8, query: { kind: "lens", lens: "inbox" } } as const;
  const threads = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), title: "fixture α", source: "codex" as const, titleSource: "explicit" as const,
    inbox: { inInbox: false }, threadStatus: "idle" as const, linkedDirectories: [],
  }));
  const load = vi.fn(() => store.readPage({
    request, scopeKey: "fixture", loadIndex: async () => ({ threads, directories: [], coverage: { state: "complete" } }),
  }));
  exporter.start();
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const pages = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      exporter.refresh("renderer.navigation", "renderer", () =>
        exporter.refresh("ipc.navigation", "renderer", () =>
          exporter.refresh("navigation.page", "demand", () =>
            pool.read({ request, consumerId: String(i), load }))))));
    const passes = stringify.mock.calls.filter(([value]) => value === pages[0]).length;
    stringify.mockRestore();
    expect(load).toHaveBeenCalledTimes(1);
    expect(pages[0].entries.length).toBe(8);
    // Only the existing owner and pool budget checks may serialize the page.
    expect(passes).toBeLessThanOrEqual(3);
    const bytes = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics
      .find(metric => metric.name === "pwragent.refresh.bytes");
    if (!bytes || !("sum" in bytes)) throw new Error("missing byte counts");
    expect(bytes.sum.dataPoints.map(point => Number(point.asInt)).sort((a, b) => a - b))
      .toEqual([1, 4, 4, 4].map(n => n * Buffer.byteLength(JSON.stringify(pages[0]))));
  } finally {
    stringify.mockRestore();
    exporter.stop();
  }
});

it("never exports orphan spans when a nested refresh exceeds the child budget", async () => {
  let spans: { spanId: string; parentSpanId?: string }[] = [];
  const exporter = new Pwf3OtlpExporter({
    endpoint,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/traces")) spans = JSON.parse(init?.body ?? "{}").resourceSpans[0].scopeSpans[0].spans;
      return { ok: true, status: 200 };
    },
  });
  await exporter.refresh("renderer.navigation", "renderer", () =>
    exporter.refresh("owner.navigation", "owner", async () => {
      for (let i = 0; i < 65; i++) exporter.recordOperation("sqlite.commit", 1, "ok");
    }), Date.now() - 100);
  await exporter.flush();
  expect(spans).toHaveLength(65);
  const ids = new Set(spans.map(span => span.spanId));
  for (const span of spans) if (span.parentSpanId) expect(ids.has(span.parentSpanId)).toBe(true);
});

it("ignores completions from a stopped recording even after restart", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 8 }), async (scheduler, count) => {
    const clock = createSimulatedClock();
    const exporter = new Pwf3OtlpExporter({ endpoint, now: clock.now });
    let reads = 0;
    let done = false;
    try {
      const pending = Array.from({ length: count }, () => exporter.refresh("threads.list", "demand", () =>
        scheduler.schedule(Promise.resolve({ toJSON: () => { reads++; return []; } }))));
      exporter.stop();
      clock.jump(-500);
      exporter.start();
      const finished = Promise.all(pending).then(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      await finished;
      expect(reads).toBe(0);
      expect((await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics
        .some(metric => metric.name === "pwragent.operation.duration")).toBe(false);
    } finally {
      exporter.stop();
      clock.restore();
    }
  }), { numRuns: dstRunCount(12), examples: [[fc.schedulerFor([1]), 1]] });
});

it("measures each shared result once while accounting for every overlapping caller", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.integer({ min: 0, max: 3 }),
    { minLength: 2, maxLength: 16 }), async (scheduler, order) => {
    const exporter = new Pwf3OtlpExporter({ endpoint });
    const clock = createSimulatedClock();
    const visits = [0, 0, 0, 0];
    const pages = visits.map((_, key) => ({
      entries: [{ toJSON: () => { visits[key]++; return key; } }],
    }));
    try {
      const calls = order.map(key => exporter.refresh("navigation.page", "demand", () =>
        scheduler.schedule(Promise.resolve(pages[key]))));
      let done = false;
      const all = Promise.all(calls).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const results = await all;
      expect(results.every((page, index) => page === pages[order[index]])).toBe(true);
      expect(visits).toEqual(pages.map((_, key) => Number(order.includes(key))));
      const metrics = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics;
      expect(metrics.find(metric => metric.name === "pwragent.refresh.rows"))
        .toMatchObject({ sum: { dataPoints: [{ asInt: order.length }] } });
    } finally {
      exporter.stop();
      clock.restore();
    }
  }), { numRuns: dstRunCount(10), examples: [[fc.schedulerFor([2, 1]), [0, 0]]] });
});
