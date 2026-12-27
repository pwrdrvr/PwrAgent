import { expect, it, vi } from "vitest";
import { recorder } from "@pwragent/shared/app-observability";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("observes an already-open connection without writing or leaking payloads", async () => {
  const db = openInMemoryStateDb();
  const bodies: Record<string, string> = {};
  let mono = 0;
  const exporter = new Pwf3OtlpExporter({
    endpoint: "http://127.0.0.1:4318",
    monotonicNow: () => mono,
    fetchImpl: async (url, init) => {
      bodies[new URL(url).pathname] = init?.body ?? "";
      return { ok: true, status: 200 };
    },
  });
  const tx = db.raw.transaction((fail: boolean) => {
    if (fail) throw new Error("private failure");
  });
  const changes = db.raw.prepare("SELECT total_changes()").pluck();
  const before = changes.get();
  vi.useFakeTimers();
  try {
    const timers = vi.getTimerCount();
    const prepare = db.raw.prepare;
    const pragma = db.raw.pragma;
    exporter.start();
    tx.immediate(false);
    expect(() => tx(true)).toThrow("private failure");
    db.raw.pragma("wal_checkpoint(PASSIVE)");
    mono = 3100;
    vi.advanceTimersByTime(1000);
    expect(await exporter.flush()).toBe(true);
    expect(changes.get()).toBe(before);
    for (const name of ["sqlite.begin", "sqlite.commit", "sqlite.rollback", "sqlite.checkpoint",
      "process.memory.usage", "v8js.memory.heap.used", "pwragent.event_loop.stalls"]) {
      expect(bodies["/v1/metrics"]).toContain(name);
    }
    expect(bodies["/v1/traces"]).toContain("event_loop.stall");
    expect(bodies["/v1/traces"]).toContain("sqlite.callback");
    expect(bodies["/v1/traces"]).toContain("sqlite.rollback");
    expect(JSON.stringify(bodies)).not.toMatch(/private failure|PASSIVE|total_changes/);
    exporter.stop();
    expect(recorder).toBeUndefined();
    expect(db.raw.prepare).toBe(prepare);
    expect(db.raw.pragma).toBe(pragma);
    expect(vi.getTimerCount()).toBe(timers);
  } finally {
    exporter.stop();
    vi.useRealTimers();
    db.close();
  }
});

it("links nested work across awaits while keeping refresh results and reasons private", async () => {
  const bodies: Record<string, string> = {};
  const exporter = new Pwf3OtlpExporter({
    endpoint: "http://127.0.0.1:4318",
    fetchImpl: async (url, init) => {
      bodies[new URL(url).pathname] = init?.body ?? "";
      return { ok: true, status: 200 };
    },
  });
  const page = { entries: [{ title: "private title" }] };
  expect(await exporter.refresh("renderer.navigation", "private reason", () =>
    exporter.refresh("owner.navigation", "demand", async () => {
      await Promise.resolve();
      exporter.recordOperation("sqlite.commit", 20, "ok");
      return page;
    }), Date.now() - 100)).toBe(page);
  await exporter.flush();
  const spans = JSON.parse(bodies["/v1/traces"]).resourceSpans[0].scopeSpans[0].spans;
  const find = (name: string) => spans.find((span: { name: string }) => span.name === name);
  expect(find("sqlite.commit").parentSpanId).toBe(find("owner.navigation").spanId);
  expect(find("owner.navigation").parentSpanId).toBe(find("renderer.navigation").spanId);
  expect(find("sqlite.commit").traceId).toBe(find("renderer.navigation").traceId);
  expect(bodies["/v1/metrics"]).toContain("pwragent.refresh.rows");
  expect(bodies["/v1/metrics"]).toContain("pwragent.refresh.bytes");
  expect(JSON.stringify(bodies)).not.toContain("private");
});

it("sums live window gauges and retains cumulative counts after a window closes", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint: "http://127.0.0.1:4318" });
  exporter.start();
  try {
    const batch = { transcripts: 2, items: 5, retained_bytes: 100, commits: 3, commit_ms: 2,
      paints: 1, paint_ms: 5, long_tasks: 0, long_task_ms: 0 };
    exporter.renderer(101, batch);
    exporter.renderer(202, batch);
    exporter.renderer(101);
    const metrics = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics;
    expect(metrics.find(metric => metric.name === "pwragent.renderer.items"))
      .toMatchObject({ unit: "{item}", gauge: { dataPoints: [{ asInt: 5 }] } });
    expect(metrics.find(metric => metric.name === "pwragent.renderer.transcripts"))
      .toMatchObject({ unit: "{transcript}", gauge: { dataPoints: [{ asInt: 2 }] } });
    expect(metrics.find(metric => metric.name === "pwragent.renderer.commits"))
      .toMatchObject({ sum: { dataPoints: [{ asInt: 6 }] } });
  } finally {
    exporter.stop();
  }
});
