import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CheckoutGrant } from "@pwragent/owner-core/resource-checkout-storage";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import {
  CheckoutEndReports, MachineLoadHistory, summarizeMachineLoad, type CheckoutUsageReport, type CpuTimes, type LoadSample,
} from "../resource-checkouts/checkout-usage-report";

/**
 * Rules for the report a thread receives when its machine CPU grant ends:
 *
 * - Every grant this process saw is reported to its holder exactly once.
 *   It is `released` when the holder released it before its deadline and
 *   `expired` when it reached the deadline; `endedAt` is the release time or
 *   the deadline, however late a poll noticed the expiry.
 * - The machine load table has at most ten rows of whole 30-second steps,
 *   and each value, and the average, is the time-weighted mean of the
 *   sampled load over that span.
 */

const T0 = 1_800_000_000_000;

describe("summarizeMachineLoad", () => {
  const samples = fc.array(fc.record({ gap: fc.integer({ min: 1, max: 20_000 }), busy: fc.integer({ min: 0, max: 180 }) }), { maxLength: 60 });

  it("is the time-weighted mean of the overlapping samples", () => {
    fc.assert(fc.property(samples, fc.integer({ min: 0, max: 400_000 }), fc.integer({ min: 1, max: 4 * 3_600_000 }), (steps, offset, span) => {
      const load: LoadSample[] = [];
      let at = T0;
      for (const { gap, busy } of steps) {
        load.push({ from: at, at: at + gap, busyCpus: busy / 10 });
        at += gap;
      }
      const from = T0 + offset;
      const to = from + span;
      const summary = summarizeMachineLoad(load, from, to);
      // Oracle: integrate each sample's overlap with [from, to).
      let weight = 0;
      let sum = 0;
      for (const sample of load) {
        const overlap = Math.min(sample.at, to) - Math.max(sample.from, from);
        if (overlap > 0) {
          weight += overlap;
          sum += overlap * sample.busyCpus;
        }
      }
      if (!weight) {
        expect(summary).toBeUndefined();
        return;
      }
      expect(summary).toBeDefined();
      expect(summary!.busyCpus.length).toBeLessThanOrEqual(10);
      expect(summary!.bucketSeconds % 30).toBe(0);
      expect(summary!.busyCpus.length).toBe(Math.ceil(span / (summary!.bucketSeconds * 1_000)));
      expect(summary!.average).toBeCloseTo(sum / weight, 1);
      const sampled = load.filter((sample) => Math.min(sample.at, to) > Math.max(sample.from, from)).map((s) => s.busyCpus);
      for (const value of summary!.busyCpus) {
        if (value === null) continue;
        expect(value).toBeGreaterThanOrEqual(Math.min(...sampled) - 0.05);
        expect(value).toBeLessThanOrEqual(Math.max(...sampled) + 0.05);
      }
    }));
  });
});

type ModelGrant = { id: string; grantedAt: number; deadlineAt: number; releasedAt?: number };

describe("CheckoutEndReports", () => {
  const grants = fc.array(fc.record({
    start: fc.integer({ min: 0, max: 60_000 }),
    duration: fc.integer({ min: 1_000, max: 60_000 }),
    release: fc.option(fc.double({ min: 0, max: 0.999, noNaN: true }), { nil: undefined }),
  }), { minLength: 1, maxLength: 3 });
  const polls = fc.array(fc.integer({ min: 0, max: 130_000 }), { maxLength: 20 });

  it("reports each grant once, released or expired, at the right end time", () => {
    fc.assert(fc.property(grants, polls, (specs, pollTimes) => {
      const model: ModelGrant[] = specs.map(({ start, duration, release }, index) => ({
        id: `g${index}`, grantedAt: T0 + start, deadlineAt: T0 + start + duration,
        // A release needs a granted, observed allocation: at least 1 ms in.
        ...(release === undefined ? {} : { releasedAt: T0 + start + 1 + Math.floor((duration - 1) * release) }),
      }));
      const reports = new CheckoutEndReports(new MachineLoadHistory(() => { throw new Error("No counters"); }), () => true);
      const live = (t: number) => model.filter((g) => g.grantedAt <= t && t < g.deadlineAt && !(g.releasedAt !== undefined && g.releasedAt <= t))
        .map((g) => grant(g));
      // The service polls after every grant and release, and on a timer.
      const events = [
        ...model.map((g) => ({ at: g.grantedAt, release: undefined as string | undefined })),
        ...model.filter((g) => g.releasedAt !== undefined).map((g) => ({ at: g.releasedAt!, release: g.id })),
        ...pollTimes.map((t) => ({ at: T0 + t, release: undefined })),
        { at: T0 + 200_000, release: undefined },
      ].sort((a, b) => a.at - b.at || Number(b.release !== undefined) - Number(a.release !== undefined));
      for (const event of events) {
        if (event.release) reports.markReleased(event.release);
        reports.observe("machine", 8, live(event.at), event.at);
      }
      const delivered = reports.take("holder");
      expect(reports.take("holder")).toEqual([]);
      expect(delivered.map((r) => r.allocationId).sort()).toEqual(model.map((g) => g.id).sort());
      for (const report of delivered) {
        const g = model.find((entry) => entry.id === report.allocationId)!;
        expect(report.ended).toBe(g.releasedAt === undefined ? "expired" : "released");
        expect(report.endedAt).toBe(g.releasedAt ?? g.deadlineAt);
        expect(report.heldMs).toBe(report.endedAt - g.grantedAt);
      }
    }));
  });

  it("keeps a holder's three latest reports", () => {
    const reports = new CheckoutEndReports(new MachineLoadHistory(() => { throw new Error("No counters"); }), () => true);
    const all = [0, 1, 2, 3].map((n) => grant({ id: `g${n}`, grantedAt: T0, deadlineAt: T0 + 60_000 + n }));
    reports.observe("machine", 8, all, T0);
    for (let n = 0; n < 4; n++) reports.observe("machine", 8, all.slice(n + 1), T0 + 60_000 + n);
    expect(reports.take("holder").map((r) => r.allocationId)).toEqual(["g1", "g2", "g3"]);
  });

  it("keeps a report for the holder whose grant it was", () => {
    const reports = new CheckoutEndReports(new MachineLoadHistory(() => { throw new Error("No counters"); }), () => true);
    const mine = grant({ id: "a", grantedAt: T0, deadlineAt: T0 + 60_000 });
    const theirs = { ...grant({ id: "b", grantedAt: T0, deadlineAt: T0 + 60_000 }), actor: { key: "other", holder: { kind: "operator", label: "x" }, manage: false } } as CheckoutGrant;
    reports.observe("machine", 8, [mine, theirs], T0);
    reports.observe("machine", 8, [], T0 + 60_000);
    expect(reports.take("holder").map((r) => r.allocationId)).toEqual(["a"]);
    expect(reports.take("other").map((r) => r.allocationId)).toEqual(["b"]);
  });
});

function grant({ id, grantedAt, deadlineAt }: ModelGrant): CheckoutGrant {
  return {
    id, actor: { key: "holder", holder: { kind: "operator", label: "Operator" }, manage: false }, purpose: "tests",
    units: 4, durationMs: deadlineAt - grantedAt, requestedAt: grantedAt, generation: 1, grantedAt, deadlineAt,
    renewals: 0, state: "granted",
  };
}

describe("ended checkout reports through the agent tools", () => {
  it("tells a thread its idle grant expired, and a released grant how it was used", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-usage-report-"));
    let clock = T0;
    // 18 cores; the machine runs at `busy` CPUs between reads.
    let busy = 1;
    let counters: CpuTimes = { busyMs: 0, totalMs: 0, cpuCount: 18 };
    let countedAt = clock;
    const readCpuTimes = () => {
      const elapsed = clock - countedAt;
      countedAt = clock;
      counters = { busyMs: counters.busyMs + elapsed * busy, totalMs: counters.totalMs + elapsed * 18, cpuCount: 18 };
      return counters;
    };
    const services = ["default", "dev"].map((profile) => new DesktopResourceCheckoutService({
      viewer: { instanceId: profile, instanceLabel: "Studio", profile, machineId: "host" },
      machineStore: openResourceCheckoutStore(path.join(root, "machine.db"), "host"), machineCpuCount: 18, readCpuTimes,
      bindings: [], now: () => clock, requestPeer: async () => { throw new Error("Offline"); }, warn: () => {},
    }));
    const [service, other] = services as [DesktopResourceCheckoutService, DesktopResourceCheckoutService];
    const caller = { backend: "codex", threadId: "t1" } as Parameters<ReturnType<typeof createResourceCheckoutToolHandler>>[2];
    const handle = createResourceCheckoutToolHandler(service);
    const handleOther = createResourceCheckoutToolHandler(other);
    const resourceId = service.localMachineResourceId();
    const step = (ms: number) => {
      for (let t = 0; t < ms; t += 2_000) {
        clock += 2_000;
        service.read();
        other.read();
      }
    };
    try {
      service.read();
      other.read();
      const first = await handle("resource_checkout_action", { action: {
        kind: "request", resourceId, idempotencyKey: "r1", purpose: "full suite", expectedDurationMs: 300_000, units: 8,
      } }, caller) as { outcome: string; allocationId: string; generation: number };
      expect(first.outcome).toBe("granted");
      busy = 9;
      step(30_000);
      busy = 1;
      step(300_000);
      const status = await handle("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller) as {
        state: string; endedCheckouts: CheckoutUsageReport[];
      };
      expect(status.state).toBe("ended");
      expect(status.endedCheckouts).toHaveLength(1);
      const [expired] = status.endedCheckouts;
      expect(expired).toMatchObject({ ended: "expired", units: 8, capacity: 18, heldMs: 300_000, requestedMs: 300_000 });
      expect(expired!.machineLoad!.busyCpus).toHaveLength(10);
      expect(expired!.machineLoad!.busyCpus[0]).toBe(9);
      expect(expired!.machineLoad!.busyCpus.slice(1)).toEqual(new Array(9).fill(1));
      expect(expired!.machineLoad!.average).toBe(1.8);
      expect(expired!.note).toContain("Expired after 5m without a release.");
      expect(expired!.note).toContain("fewer than half of the 8");
      // Delivered once; the other profile never reports this thread's grant.
      expect(await handle("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller)).not.toHaveProperty("endedCheckouts");
      expect(await handleOther("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller)).toBeNull();

      const second = await handle("resource_checkout_action", { action: {
        kind: "request", resourceId, idempotencyKey: "r2", purpose: "lint", expectedDurationMs: 120_000, units: 4,
      } }, caller) as { allocationId: string; generation: number };
      busy = 5;
      step(40_000);
      const released = await handle("resource_checkout_action", { action: {
        kind: "release", resourceId, allocationId: second.allocationId, generation: second.generation, idempotencyKey: "r2-release",
      } }, caller) as { outcome: string; endedCheckouts: CheckoutUsageReport[] };
      expect(released.outcome).toBe("accepted");
      expect(released.endedCheckouts).toEqual([expect.objectContaining({
        ended: "released", heldMs: 40_000, requestedMs: 120_000, machineLoad: expect.objectContaining({ average: 5 }),
      })]);
      expect(released.endedCheckouts[0]!.note).toBe(
        "Released after 40s of the 2m requested. The whole machine averaged 5 busy CPUs of 18 (peak 5) while this thread held 4.",
      );
    } finally {
      await Promise.all(services.map((s) => s.close()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
