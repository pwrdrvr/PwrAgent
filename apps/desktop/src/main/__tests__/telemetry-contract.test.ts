import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";

const endpoint = "http://127.0.0.1:4318";
const dashboard = JSON.parse(readFileSync(new URL("../../../../../docs/pwragent-grafana.json", import.meta.url), "utf8")) as {
  panels: Array<{ title: string; targets: Array<{ expr: string; legendFormat: string }> }>;
};

it("distinguishes 10 microsecond commits from millisecond commits", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint });
  for (const ms of [0.001, 0.01, 0.01, 0.1, 1, 61_000]) exporter.recordOperation("sqlite.commit", ms, "ok");
  const metric = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics
    .find(m => m.name === "pwragent.operation.duration");
  if (!metric || !("histogram" in metric)) throw new Error("Missing operation histogram");
  const point = metric.histogram.dataPoints[0];
  expect(metric.unit).toBe("ms");
  expect(point.bucketCounts).toHaveLength(point.explicitBounds.length + 1);
  expect(Number(point.bucketCounts.at(-1))).toBe(1);
  for (const [ms, count] of [[0.001, 1], [0.01, 2], [0.1, 1], [1, 1]]) {
    expect(Number(point.bucketCounts[point.explicitBounds.indexOf(ms)])).toBe(count);
  }
});

it("preserves fractional renderer duration sums and gives each event its own PromQL rate", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint });
  exporter.start();
  try {
    exporter.renderer(1, { commits: 2, commit_ms: 0.125, paints: 1, paint_ms: 4.25, long_tasks: 1,
      long_task_ms: 61.5, transcripts: 1, items: 3, retained_bytes: 100 });
    const metrics = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics;
    const averages = dashboard.panels.find(panel => panel.title === "Mean renderer duration")?.targets;
    for (const [event, count, total] of [
      ["commit", "commits", 0.125], ["paint", "paints", 4.25], ["long_task", "long_tasks", 61.5],
    ] as const) {
      expect(metrics.find(m => m.name === `pwragent.renderer.${event}.duration`)).toMatchObject({
        unit: "ms", sum: { isMonotonic: true, dataPoints: [{ asDouble: total }] },
      });
      const target = averages?.find(t => t.expr.includes(`pwragent_renderer_${event}_duration_milliseconds_total`));
      expect(target?.expr).toContain(`rate(pwragent_renderer_${count}_total`);
    }
  } finally {
    exporter.stop();
  }
});

it("keeps co-labelled event rates distinct and scopes every panel by service and process", () => {
  const events = dashboard.panels.find(panel => panel.title === "Renderer events per second")!.targets;
  expect(events).toHaveLength(3);
  for (const count of ["commits", "paints", "long_tasks"]) {
    expect(events.filter(target => target.expr.includes(`rate(pwragent_renderer_${count}_total`))).toHaveLength(1);
  }
  expect(new Set(events.map(t => t.legendFormat)).size).toBe(3);
  for (const { expr } of dashboard.panels.flatMap(panel => panel.targets)) {
    expect(expr).toContain('job=~"$service"');
    expect(expr).toContain('instance=~"$instance"');
  }
});
