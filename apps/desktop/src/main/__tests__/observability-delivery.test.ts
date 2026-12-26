import { expect, it, vi } from "vitest";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const endpoint = "http://127.0.0.1:4318";

it("shares an opaque resource identity across exporters without labeling metrics by peer", async () => {
  const resource = async (instanceId: string) => {
    const exporter = new Pwf3OtlpExporter({ endpoint, instanceId });
    const payload = (await exporter.collectMetricsPayload()).resourceMetrics[0];
    expect(JSON.stringify(payload)).not.toContain(instanceId);
    expect(JSON.stringify(payload.scopeMetrics)).not.toContain("service.instance.id");
    return payload.resource.attributes.find(attr => attr.key === "service.instance.id")?.value;
  };
  const first = await resource("private-peer");
  expect(first).toMatchObject({
    stringValue: expect.stringMatching(/^[a-z0-9_-]{1,32}:[a-z0-9_-]{1,32}:[a-f0-9]{8}$/),
  });
  expect(await resource("another-private-peer")).toEqual(first);
});

function traceFixture(rejectFirst = false) {
  let mono = 0;
  let metrics = 0;
  const batches: { name: string; parentSpanId?: string; spanId: string; startTimeUnixNano: string; endTimeUnixNano: string }[][] = [];
  const exporter = new Pwf3OtlpExporter({
    endpoint,
    monotonicNow: () => mono,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/metrics")) metrics++;
      if (url.endsWith("/traces")) {
        batches.push(JSON.parse(init?.body ?? "{}").resourceSpans[0].scopeSpans[0].spans);
        if (rejectFirst && batches.length === 1) return { ok: false, status: 503 };
      }
      return { ok: true, status: 200 };
    },
  });
  return { exporter, batches, metrics: () => metrics, recover: () => { mono += 200_000; } };
}

it("retries a full trace batch without new events or replaying accepted metrics", async () => {
  const { exporter, batches, metrics, recover } = traceFixture(true);
  for (let i = 0; i < 513; i++) exporter.recordOperation("sqlite.commit", 20, "ok");
  expect(await exporter.flush()).toBe(false);
  recover();
  expect(await exporter.flush()).toBe(true);
  expect(await exporter.flush()).toBe(true);
  expect(metrics()).toBe(1);
  expect(batches[0]).toHaveLength(512);
  expect(batches).toHaveLength(2);
  expect(batches[1]).toEqual(batches[0]);
});

it("preserves fractional milliseconds in trace duration", async () => {
  const { exporter, batches } = traceFixture();
  exporter.recordOperation("sqlite.commit", 0.01, "error");
  await exporter.flush();
  const [span] = batches[0];
  expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBe(10_000n);
});

it("observes each RETURNING completion or error exactly once, including early iterator close", () => {
  const db = openInMemoryStateDb();
  const exporter = new Pwf3OtlpExporter({ endpoint });
  const record = vi.spyOn(exporter, "recordOperation");
  try {
    db.raw.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
    exporter.start();
    const insert = db.raw.prepare("INSERT INTO sample VALUES (?) RETURNING id");
    insert.get(1);
    insert.all(2);
    expect([...insert.iterate(3)]).toHaveLength(1);
    const rows = db.raw.prepare("DELETE FROM sample RETURNING id").iterate();
    rows.next();
    rows.return?.();
    rows.next();
    insert.get(4);
    expect(() => insert.get(4)).toThrow();
    expect(() => insert.all(4)).toThrow();
    expect(() => insert.iterate(4).next()).toThrow();
    expect(record.mock.calls.map(([name, , outcome]) => [name, outcome])).toEqual([
      ...Array(5).fill(["sqlite.write.implicit", "ok"]),
      ...Array(3).fill(["sqlite.write.implicit", "error"]),
    ]);
  } finally {
    exporter.stop();
    db.close();
  }
});

it("distinguishes a deferred constraint failure at commit from a throwing callback", () => {
  const db = openInMemoryStateDb();
  const exporter = new Pwf3OtlpExporter({ endpoint });
  const record = vi.spyOn(exporter, "recordOperation");
  try {
    db.raw.exec("PRAGMA foreign_keys = ON; CREATE TABLE parent(id INTEGER PRIMARY KEY);"
      + "CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)");
    exporter.start();
    const tx = db.raw.transaction((fail: boolean) => {
      db.raw.prepare("INSERT INTO child VALUES (1) RETURNING id").get();
      if (fail) throw new Error("callback");
    });
    expect(() => tx(false)).toThrow(/FOREIGN KEY/);
    expect(() => tx(true)).toThrow("callback");
    expect(record.mock.calls.map(([name, , outcome]) => [name, outcome])).toEqual([
      ["sqlite.begin", "ok"], ["sqlite.write", "ok"], ["sqlite.commit", "error"],
      ["sqlite.begin", "ok"], ["sqlite.write", "ok"], ["sqlite.callback", "error"], ["sqlite.rollback", "ok"],
    ]);
  } finally {
    exporter.stop();
    db.close();
  }
});

it("keeps run statement timing separate from explicit commit and reports a busy callback once", () => {
  const db = openInMemoryStateDb();
  const exporter = new Pwf3OtlpExporter({ endpoint });
  const record = vi.spyOn(exporter, "recordOperation");
  try {
    db.raw.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
    exporter.start();
    const insert = db.raw.prepare("INSERT INTO sample VALUES (?)");
    insert.run(1);
    expect(() => insert.run(1)).toThrow();
    db.raw.transaction(() => insert.run(2))();
    const busy = Object.assign(new Error("blocked"), { code: "SQLITE_BUSY" });
    expect(() => db.raw.transaction(() => { throw busy; })()).toThrow(busy);
    expect(record.mock.calls.map(([name, , result]) => [name, result])).toEqual([
      ["sqlite.write.implicit", "ok"], ["sqlite.write.implicit", "error"],
      ["sqlite.begin", "ok"], ["sqlite.write", "ok"], ["sqlite.commit", "ok"],
      ["sqlite.begin", "ok"], ["sqlite.callback", "busy"], ["sqlite.rollback", "ok"],
    ]);
  } finally {
    exporter.stop();
    db.close();
  }
});

it.each(["replacement", "restart"])("isolates an open RETURNING iterator across recorder %s", mode => {
  const db = openInMemoryStateDb();
  const first = new Pwf3OtlpExporter({ endpoint });
  const next = mode === "restart" ? first : new Pwf3OtlpExporter({ endpoint });
  const record = vi.spyOn(next, "recordOperation");
  try {
    db.raw.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
    first.start();
    const insert = db.raw.prepare("INSERT INTO sample VALUES (?) RETURNING id");
    const rows = insert.iterate(1);
    expect(rows.next().done).toBe(false);
    first.stop();
    next.start();
    expect(rows.next().done).toBe(true);
    insert.get(2);
    expect(record.mock.calls.map(([name]) => name)).toEqual(["sqlite.write.implicit"]);
  } finally {
    first.stop();
    next.stop();
    db.close();
  }
});

it("keeps a callback failure and rollback after 63 routine writes fill a refresh", async () => {
  const db = openInMemoryStateDb();
  const { exporter, batches } = traceFixture();
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    db.raw.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY)");
    exporter.start();
    const insert = db.raw.prepare("INSERT INTO sample VALUES (?)");
    const transaction = db.raw.transaction(() => {
      for (let i = 0; i < 63; i++) insert.run(i);
      throw new Error("abort");
    });
    await exporter.refresh("threads.list", "demand", async () => {
      // A handled failure still needs to trigger sampling of the successful root.
      expect(transaction).toThrow("abort");
    });
    await exporter.flush();
    const spans = batches[0] ?? [];
    expect(spans.map(span => span.name)).toEqual(expect.arrayContaining([
      "threads.list", "sqlite.begin", "sqlite.callback", "sqlite.rollback",
    ]));
    expect(spans).toHaveLength(65);
    expect(spans.slice(1).every(span => span.parentSpanId === spans[0].spanId)).toBe(true);
    const duration = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics
      .find(metric => metric.name === "pwragent.operation.duration");
    if (!duration || !("histogram" in duration)) throw new Error("missing histogram");
    expect(Number(duration.histogram.dataPoints.find(point => point.attributes.some(attr =>
      attr.key === "operation" && "stringValue" in attr.value && attr.value.stringValue === "sqlite.write",
    ))?.count)).toBe(63);
  } finally {
    random.mockRestore();
    exporter.stop();
    db.close();
  }
});

it("keeps a nested slow commit ahead of routine writes when the export queue is nearly full", async () => {
  const { exporter, batches } = traceFixture();
  for (let i = 0; i < 509; i++) exporter.recordOperation("sqlite.checkpoint", 15, "ok");
  await exporter.refresh("threads.list", "demand", async () => {
    for (let i = 0; i < 100; i++) exporter.recordOperation("sqlite.write", 0.01, "ok");
    await exporter.refresh("owner.navigation", "owner", async () => {
      exporter.recordOperation("sqlite.commit", 25, "ok");
    });
  });
  await exporter.flush();
  expect(batches[0]).toHaveLength(512);
  const [root, owner, commit] = batches[0].slice(-3);
  expect([root.name, owner.name, commit.name]).toEqual(["threads.list", "owner.navigation", "sqlite.commit"]);
  expect(owner.parentSpanId).toBe(root.spanId);
  expect(commit.parentSpanId).toBe(owner.spanId);
});
