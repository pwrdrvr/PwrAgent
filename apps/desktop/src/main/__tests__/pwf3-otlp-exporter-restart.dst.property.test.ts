import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  Pwf3OtlpExporter,
  type OtlpFetch,
  type OtlpLogsPayload,
} from "../federation/pwf3-otlp-exporter";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * Rule: the exporter outlives a Federation restart (stop, then start), so a
 * log record it accepted reaches the collector once the collector answers,
 * however restarts, outages, Send now and clock jumps interleave with the
 * POSTs in flight. Once an export is delivered, status reports no failure,
 * whatever the wall clock did.
 */

type Op =
  | { kind: "log" }
  | { kind: "flush"; force: boolean }
  | { kind: "restart" }
  | { kind: "collector"; up: boolean }
  | { kind: "step" }
  | { kind: "advance"; ms: number }
  | { kind: "jumpWall"; ms: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.constant({ kind: "log" as const }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("flush" as const), force: fc.boolean() }), weight: 3 },
  { arbitrary: fc.constant({ kind: "restart" as const }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("collector" as const), up: fc.boolean() }), weight: 1 },
  { arbitrary: fc.constant({ kind: "step" as const }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 120_000 }) }), weight: 1 },
  {
    arbitrary: fc.record({ kind: fc.constant("jumpWall" as const), ms: fc.integer({ min: -600_000, max: 600_000 }) }),
    weight: 1,
  },
);

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

async function replay(scheduler: fc.Scheduler, ops: Op[]): Promise<void> {
  let wallMs = 1_700_000_000_000;
  let monoMs = 10_000;
  let collectorUp = true;
  let recorded = 0;
  const delivered = new Set<number>();
  const pending = new Set<Promise<boolean>>();

  // The scheduler decides when each POST lands. It only gates timing: the
  // outcome is thrown outside it, where the exporter awaits it.
  const arrive = scheduler.scheduleFunction(async function post(_url: string) {});
  const fetchImpl: OtlpFetch = async (url, init) => {
    await arrive(url);
    // A stopped exporter aborts its requests; the collector never sees them.
    if (init?.signal?.aborted) throw abortError();
    if (!collectorUp) throw new TypeError("fetch failed");
    if (url.endsWith("/v1/logs")) {
      const payload = JSON.parse(init?.body ?? "{}") as OtlpLogsPayload;
      for (const record of payload.resourceLogs[0].scopeLogs[0].logRecords) {
        const seq = record.attributes.find((attr) => attr.key === "seq");
        if (seq && "intValue" in seq.value) delivered.add(Number(seq.value.intValue));
      }
    }
    return { ok: true, status: 200 };
  };

  const exporter = new Pwf3OtlpExporter({
    endpoint: "http://127.0.0.1:4318",
    // Timer flushes stay out of the run; the model drives every flush.
    intervalMs: 300_000,
    now: () => wallMs,
    monotonicNow: () => monoMs,
    fetchImpl,
  });
  const track = (flush: Promise<boolean>) => {
    pending.add(flush);
    void flush.then(() => pending.delete(flush));
  };

  exporter.start();
  try {
    for (const op of ops) {
      switch (op.kind) {
        case "log":
          exporter.recordLogEvent({
            severity: "INFO",
            body: "federation.session.opened",
            attributes: { seq: recorded },
          });
          recorded += 1;
          break;
        case "flush":
          track(exporter.flush({ force: op.force }));
          break;
        case "restart":
          exporter.stop();
          exporter.start();
          break;
        case "collector":
          collectorUp = op.up;
          break;
        case "step":
          if (scheduler.count() > 0) await scheduler.waitOne();
          await new Promise<void>((resolve) => setImmediate(resolve));
          break;
        case "advance":
          monoMs += op.ms;
          wallMs += op.ms;
          break;
        case "jumpWall":
          wallMs += op.ms;
          break;
      }
    }

    // Settle: the collector comes back and the operator presses Send now
    // until nothing is left in flight.
    collectorUp = true;
    await drainSchedulerUntil(scheduler, () => pending.size === 0 && scheduler.count() === 0);
    for (let attempt = 0; attempt < 8 && delivered.size < recorded; attempt += 1) {
      wallMs += 1_000;
      const flush = exporter.flush({ force: true });
      track(flush);
      await drainSchedulerUntil(scheduler, () => pending.size === 0 && scheduler.count() === 0);
    }

    const missing = Array.from({ length: recorded }, (_, seq) => seq).filter((seq) => !delivered.has(seq));
    expect({ missing }).toEqual({ missing: [] });

    // A delivered export clears the failure, even when the wall clock ran backwards.
    if (recorded > 0) expect(exporter.status().consecutiveFailures).toBe(0);
  } finally {
    exporter.stop();
  }
}

describe("DST: OTLP exporter across Federation restarts", () => {
  // Counterexample: a restart aborts the logs POST in flight. The records it
  // carried were already off the queue and were dropped, not requeued.
  it("delivers a log record whose POST a restart aborted", () =>
    fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        replay(scheduler, [
          { kind: "log" },
          { kind: "flush", force: true },
          { kind: "restart" },
          { kind: "step" },
        ])),
      { numRuns: 1 },
    ));

  // Counterexample: the collector answered the metrics POST, then a restart
  // landed before the logs POST. The logs taken for that batch were dropped.
  it("delivers log records queued behind metrics when a restart lands between POSTs", async () => {
    const delivered: string[] = [];
    let restartDuringMetrics = true;
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      intervalMs: 300_000,
      now: () => 1_700_000_000_000,
      monotonicNow: () => 10_000,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/metrics") && restartDuringMetrics) {
          restartDuringMetrics = false;
          exporter.stop();
          exporter.start();
        }
        if (url.endsWith("/v1/logs")) {
          const payload = JSON.parse(init?.body ?? "{}") as OtlpLogsPayload;
          for (const record of payload.resourceLogs[0].scopeLogs[0].logRecords) {
            delivered.push(record.body.stringValue);
          }
        }
        return { ok: true, status: 200 };
      },
    });
    exporter.start();
    try {
      exporter.recordLogEvent({ severity: "INFO", body: "federation.session.opened", attributes: {} });
      expect(await exporter.flush()).toBe(false);
      expect(await exporter.flush({ force: true })).toBe(true);
      expect(delivered).toEqual(["federation.session.opened"]);
    } finally {
      exporter.stop();
    }
  });

  it("model: every accepted log record reaches the collector", () =>
    fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        replay,
      ),
      { numRuns: dstRunCount(25) },
    ));
});
