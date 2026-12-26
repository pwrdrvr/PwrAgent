import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { Pwf3OtlpExporter, type OtlpMetricsPayload } from "../federation/pwf3-otlp-exporter";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const endpoint = "http://127.0.0.1:4318";

function sample(items: number) {
  return {
    transcripts: 1, items, retained_bytes: 16 * items,
    commits: 1, commit_ms: 0.125, paints: 0, paint_ms: 0, long_tasks: 0, long_task_ms: 0,
  };
}

function values(payload: OtlpMetricsPayload) {
  const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
  return Object.fromEntries(metrics.flatMap(metric => {
    const key = metric.name.slice("pwragent.renderer.".length);
    if (!metric.name.startsWith("pwragent.renderer.")) return [];
    const point = "gauge" in metric ? metric.gauge.dataPoints[0] : "sum" in metric ? metric.sum.dataPoints[0] : undefined;
    return point ? [[key, Number("asDouble" in point ? point.asDouble : point.asInt)]] : [];
  }));
}

it("does not revisit unchanged windows on every metrics flush", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint });
  exporter.start();
  try {
    let reads = 0;
    exporter.renderer(1, { ...sample(5), get items() { reads++; return 5; } });
    for (let i = 0; i < 4; i++) {
      exporter.renderer(2, sample(i));
      expect(values(await exporter.collectMetricsPayload()).items).toBe(5 + i);
    }
    expect(reads).toBe(1);
  } finally {
    exporter.stop();
  }
});

it("forgets live gauges when a window closes while recording is disabled", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint });
  exporter.start();
  try {
    exporter.renderer(1, sample(3));
    exporter.stop();
    // The window destruction hook has no active recorder to notify here.
    exporter.start();
    expect(values(await exporter.collectMetricsPayload())).toMatchObject({
      items: 0, transcripts: 0, retained_bytes: 0, commits: 1,
    });
  } finally {
    exporter.stop();
  }
});

type Step = { window: number; items: number; action: "send" | "close" | "restart" };
const step: fc.Arbitrary<Step> = fc.record({
  window: fc.integer({ min: 1, max: 4 }),
  items: fc.integer({ min: 0, max: 20 }),
  action: fc.constantFrom("send", "close", "restart"),
});

async function replay(scheduler: fc.Scheduler, steps: Step[]) {
  const clock = createSimulatedClock();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const live = new Map<number, number>();
  let commits = 0;
  let mono = 0;
  let posted = 0;
  let accepted: ReturnType<typeof values> | undefined;
  const firstPostStarted = Promise.withResolvers<void>();
  const exporter = new Pwf3OtlpExporter({
    endpoint, now: clock.now, monotonicNow: () => mono,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init?.body ?? "") as OtlpMetricsPayload;
      const ok = ++posted > 1;
      if (posted === 1) firstPostStarted.resolve();
      await scheduler.schedule(Promise.resolve());
      if (ok) accepted = values(payload);
      return { ok, status: ok ? 200 : 503 };
    },
  });
  const expected = () => {
    const items = [...live.values()].reduce((a, b) => a + b, 0);
    return { items, retained_bytes: items * 16, transcripts: live.size, commits, "commit.duration": commits * 0.125 };
  };
  const send = (id: number, items: number) => {
    live.set(id, items);
    commits++;
    exporter.renderer(id, sample(items));
  };
  try {
    exporter.start();
    send(1, 2);
    const first = exporter.flush();
    await firstPostStarted.promise;
    const changes = steps.map(step => scheduler.schedule(Promise.resolve()).then(async () => {
      if (step.action === "restart") {
        exporter.stop();
        live.clear();
        clock.jump(-100);
        exporter.start();
      } else if (step.action === "close") {
        live.delete(step.window);
        exporter.renderer(step.window);
      } else {
        send(step.window, step.items);
      }
      const snapshot = exporter.collectMetricsPayload();
      const want = expected();
      expect(values(await snapshot)).toMatchObject(want);
    }));
    let done = false;
    const all = Promise.allSettled([first, ...changes]).then(results => {
      done = true;
      return results;
    });
    await drainSchedulerUntil(scheduler, () => done);
    for (const result of await all) if (result.status === "rejected") throw result.reason;
    mono += 100_000;
    clock.advance(100_000);
    done = false;
    const retry = exporter.flush().then(ok => { done = true; return ok; });
    await drainSchedulerUntil(scheduler, () => done);
    expect(await retry).toBe(true);
    expect(accepted).toMatchObject(expected());
  } finally {
    exporter.stop();
    vi.useRealTimers();
    clock.restore();
  }
}

it("drops the prior snapshot when restart races a failed POST and a fresh empty window", () =>
  replay(fc.schedulerFor([3, 2, 1, 4]), [
    { window: 1, items: 0, action: "send" },
    { window: 1, items: 0, action: "restart" },
  ]));

it("exports the latest live snapshots and all event deltas through failed and overlapping sends", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, {
    minLength: 2, maxLength: 14, size: "max",
  }), replay), { numRuns: dstRunCount(8) });
});
