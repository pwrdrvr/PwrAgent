import { describe, expect, it } from "vitest";
import { Pwf3OtlpExporter, type OtlpFetch } from "../federation/pwf3-otlp-exporter";

function dirtyExporter(fetchImpl: OtlpFetch, clock = { mono: 10_000 }) {
  const exporter = new Pwf3OtlpExporter({
    endpoint: "http://127.0.0.1:4318",
    intervalMs: 5_000,
    now: () => 1_700_000_000_000,
    monotonicNow: () => clock.mono,
    fetchImpl,
  });
  exporter.recordFrame({
    peerId: "peer-1",
    protocol: "pwf3",
    direction: "sent",
    lane: "rpc",
    frameType: "RPC_REQ",
    wireBytes: 64,
  });
  return exporter;
}

describe("Pwf3OtlpExporter delivery status", () => {
  it.each([
    ["rejected", async () => ({ ok: false, status: 404 }), { lastErrorKind: "rejected", lastErrorStatus: 404 }],
    ["unreachable", async () => { throw new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:4318"); }, { lastErrorKind: "unreachable" }],
    ["timeout", async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }, { lastErrorKind: "timeout" }],
  ] as const)("reports a %s export as a content-free category", async (_name, fetchImpl, expected) => {
    const exporter = dirtyExporter(fetchImpl as OtlpFetch);
    expect(await exporter.flush()).toBe(false);
    const status = exporter.status();
    expect(status).toMatchObject({ failedBatches: 1, ...expected });
    if (expected.lastErrorKind !== "rejected") expect(status.lastErrorStatus).toBeUndefined();
    // The error message and its address stay out of the status.
    expect(JSON.stringify(status)).not.toMatch(/ECONNREFUSED|timed out/);
  });

  it("lets an explicit flush skip the backoff that timer flushes keep", async () => {
    let collectorUp = false;
    let calls = 0;
    const exporter = dirtyExporter(async () => {
      calls += 1;
      if (!collectorUp) throw new TypeError("fetch failed");
      return { ok: true, status: 200 };
    });
    expect(await exporter.flush()).toBe(false);
    expect(calls).toBe(1);
    collectorUp = true;
    // Still inside the backoff window: a timer flush sends nothing.
    expect(await exporter.flush()).toBe(false);
    expect(calls).toBe(1);
    // Send now after starting the collector.
    expect(await exporter.flush({ force: true })).toBe(true);
    expect(exporter.status()).toMatchObject({ exportedBatches: 1, failedBatches: 1 });
  });
});
