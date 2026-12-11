import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CheckoutDomainRecord, CheckoutGrant, CheckoutReceipt, CheckoutStore } from "@pwragent/owner-core/resource-checkout-storage";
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
      const summary = summarizeMachineLoad(load, from, to, 18);
      // Oracle: integrate each sample's overlap with [from, to). The upper
      // bound puts a straddling sample's busy time inside the span and
      // counts unsampled time as all 18 CPUs busy.
      let weight = 0;
      let sum = 0;
      let upper = 0;
      for (const sample of load) {
        const overlap = Math.min(sample.at, to) - Math.max(sample.from, from);
        if (overlap > 0) {
          weight += overlap;
          sum += overlap * sample.busyCpus;
          upper += Math.min(18 * overlap, sample.busyCpus * (sample.at - sample.from));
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
      expect(summary!.coverage).toBeCloseTo(weight / span, 2);
      expect(summary!.maxAverage).toBeCloseTo((upper + (span - weight) * 18) / span, 6);
      expect(summary!.maxAverage).toBeGreaterThanOrEqual(sum / span - 1e-9);
      const sampled = load.filter((sample) => Math.min(sample.at, to) > Math.max(sample.from, from)).map((s) => s.busyCpus);
      for (const value of summary!.busyCpus) {
        if (value === null) continue;
        expect(value).toBeGreaterThanOrEqual(Math.min(...sampled) - 0.05);
        expect(value).toBeLessThanOrEqual(Math.max(...sampled) + 0.05);
      }
    }));
  });
});

describe("MachineLoadHistory.buckets", () => {
  it("averages each aligned bucket over the samples that overlap it, and skips empty ones", () => {
    fc.assert(fc.property(
      fc.array(fc.record({ gap: fc.integer({ min: 1, max: 90_000 }), busy: fc.integer({ min: 0, max: 80 }) }), { maxLength: 40 }),
      fc.integer({ min: 0, max: 600_000 }), fc.integer({ min: 1, max: 1_800_000 }),
      (steps, offset, span) => {
        let clock = T0;
        let busyMs = 0;
        const history = new MachineLoadHistory(() => ({ busyMs, totalMs: (clock - T0) * 8, cpuCount: 8 }));
        const samples: LoadSample[] = [];
        history.sample(clock);
        for (const { gap, busy } of steps) {
          const level = busy / 10;
          const from = clock;
          clock += Math.max(gap, 1_000);
          busyMs += (clock - from) * level;
          history.sample(clock);
          samples.push({ from, at: clock, busyCpus: level });
        }
        const from = T0 + offset;
        const to = from + span;
        const buckets = history.buckets(from, to, 30_000);
        // Oracle: each aligned bucket from the one holding `from` to the
        // one holding `to`, as the time-weighted mean of what overlaps it.
        const expected: { startAt: number; busyCpus: number }[] = [];
        for (let start = Math.floor(from / 30_000) * 30_000; start <= to; start += 30_000) {
          let weight = 0;
          let sum = 0;
          for (const sample of samples) {
            const overlap = Math.min(sample.at, start + 30_000) - Math.max(sample.from, start);
            if (overlap > 0) {
              weight += overlap;
              sum += overlap * sample.busyCpus;
            }
          }
          if (weight) expected.push({ startAt: start, busyCpus: sum / weight });
        }
        expect(buckets.map((bucket) => bucket.startAt)).toEqual(expected.map((bucket) => bucket.startAt));
        // Rounded to one decimal place.
        for (const [index, bucket] of buckets.entries()) {
          expect(Math.abs(bucket.busyCpus - expected[index]!.busyCpus)).toBeLessThanOrEqual(0.05 + 1e-9);
        }
      },
    ));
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
      expect(expired!.note).toContain("Expired after 5m (5m requested) without a release.");
      expect(expired!.note).toContain("fewer than half of the 8");
      // Status shows it again; the next request delivers it once. The other
      // profile never reports this thread's grant.
      expect(await handle("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller)).toHaveProperty("endedCheckouts");
      expect(await handleOther("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller)).toBeNull();

      const second = await handle("resource_checkout_action", { action: {
        kind: "request", resourceId, idempotencyKey: "r2", purpose: "lint", expectedDurationMs: 120_000, units: 4,
      } }, caller) as { allocationId: string; generation: number; endedCheckouts: CheckoutUsageReport[] };
      expect(second.endedCheckouts.map((report) => report.allocationId)).toEqual([first.allocationId]);
      expect(await handle("resource_checkout_status", { resourceId, idempotencyKey: "r1" }, caller)).not.toHaveProperty("endedCheckouts");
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
        "Released after 40s (2m requested). The whole machine averaged 5 busy CPUs of 18 (peak 5) while this thread held 4.",
      );
    } finally {
      await Promise.all(services.map((s) => s.close()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * A model of report delivery through the real service and tool handler,
 * with a fake clock and machine load:
 *
 * - Every grant a local thread held that this service saw end is reported
 *   to that thread: `released` at the release, `expired` at the deadline.
 *   Release, status and wait results show pending reports and keep them;
 *   the next request result delivers them, and they are not shown again.
 *   A restart forgets pending reports and grants that ended unobserved.
 * - "Used fewer than half" is sound: the whole machine's true average over
 *   the hold was below half the units held, whatever was not sampled.
 * - A thread with no grant to watch costs no extra observation.
 */
const MODEL_CAPACITY = 8;

function memoryMachineStore(): CheckoutStore & { close(): void } {
  const records = new Map<string, string>();
  const receipts = new Map<string, string>();
  const tx = {
    read: (id: string) => {
      const value = records.get(id);
      return value === undefined ? undefined : JSON.parse(value) as CheckoutDomainRecord;
    },
    list: () => [...records.values()].map((value) => JSON.parse(value) as CheckoutDomainRecord),
    save: (record: CheckoutDomainRecord) => { records.set(record.definition.resourceId, JSON.stringify(record)); },
    receipt: (actor: string, key: string) => {
      const value = receipts.get(`${actor}\0${key}`);
      return value === undefined ? undefined : JSON.parse(value) as CheckoutReceipt;
    },
    recordReceipt: (actor: string, key: string, receipt: CheckoutReceipt) => { receipts.set(`${actor}\0${key}`, JSON.stringify(receipt)); },
  };
  return { change: (apply) => apply(tx), read: tx.read, readAll: () => tx.list(), receipt: tx.receipt, close: () => {} };
}

type UsageStep =
  | { kind: "request"; thread: number; units: number; minutes: number }
  | { kind: "release"; thread: number }
  | { kind: "status"; thread: number }
  | { kind: "advance"; seconds: number; busy: number }
  | { kind: "restart" }
  | { kind: "peer"; units: number; minutes: number };

const usageStepArb: fc.Arbitrary<UsageStep> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("request" as const), thread: fc.nat({ max: 2 }),
    units: fc.integer({ min: 1, max: MODEL_CAPACITY }), minutes: fc.integer({ min: 1, max: 10 }),
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("release" as const), thread: fc.nat({ max: 2 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("status" as const), thread: fc.nat({ max: 2 }) }) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("advance" as const), seconds: fc.integer({ min: 10, max: 300 }), busy: fc.integer({ min: 0, max: MODEL_CAPACITY }),
  }) },
  { weight: 1, arbitrary: fc.constant({ kind: "restart" as const }) },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant("peer" as const), units: fc.integer({ min: 1, max: MODEL_CAPACITY }), minutes: fc.integer({ min: 1, max: 10 }),
  }) },
);

type ModelHold = { id: string; thread: number; units: number; grantedAt: number; deadlineAt: number; releasedAt?: number };

async function replayUsage(steps: readonly UsageStep[]): Promise<void> {
  const store = memoryMachineStore();
  let clock = T0;
  // Busy CPUs from each time on; the counters integrate it exactly.
  const load: { at: number; busy: number }[] = [{ at: T0, busy: 0 }];
  const busyMsAt = (t: number) => {
    let total = 0;
    for (const [index, segment] of load.entries()) {
      const end = Math.min(t, load[index + 1]?.at ?? Infinity);
      if (end > segment.at) total += (end - segment.at) * segment.busy;
    }
    return total;
  };
  const readCpuTimes = (): CpuTimes => ({ busyMs: busyMsAt(clock), totalMs: (clock - T0) * MODEL_CAPACITY, cpuCount: MODEL_CAPACITY });
  const open = (profile: string) => new DesktopResourceCheckoutService({
    viewer: { instanceId: profile, instanceLabel: "Studio", profile, machineId: "host" },
    machineStore: store, machineCpuCount: MODEL_CAPACITY, readCpuTimes,
    bindings: [], now: () => clock, requestPeer: async () => { throw new Error("Offline"); }, warn: () => {},
  });
  let local = open("default");
  const peer = open("dev");
  let polls = 0;
  const countPolls = (service: DesktopResourceCheckoutService) => {
    const target = service as unknown as { poll(): void };
    const poll = target.poll.bind(service);
    target.poll = () => { polls += 1; poll(); };
  };
  countPolls(local);
  let handle = createResourceCheckoutToolHandler(local);
  const handlePeer = createResourceCheckoutToolHandler(peer);
  const resourceId = local.localMachineResourceId();
  const caller = (thread: number) => ({ backend: "codex", threadId: `t${thread}` }) as Parameters<typeof handle>[2];
  const alive = new Map<string, ModelHold>();
  const pending: ModelHold[][] = [[], [], []];
  const lastKey: (string | undefined)[] = [];
  let peerGrant: { allocationId: string; generation: number } | undefined;

  /** Grants this service tracked that have now ended, into each thread's pending list. */
  const settle = () => {
    for (const [id, hold] of alive) {
      if (hold.releasedAt === undefined && hold.deadlineAt > clock) continue;
      alive.delete(id);
      // Oldest end first; ties by grant time, then allocation.
      const endedAt = (entry: ModelHold) => entry.releasedAt ?? entry.deadlineAt;
      pending[hold.thread] = [...pending[hold.thread]!, hold]
        .sort((a, b) => endedAt(a) - endedAt(b) || a.grantedAt - b.grantedAt || (a.id < b.id ? -1 : 1)).slice(-3);
    }
  };
  const observe = () => {
    local.read();
    peer.read();
    const resource = local.read().resources.find((entry) => entry.resourceId === resourceId)!;
    for (const allocation of resource.allocations) {
      const { holder } = allocation;
      if (holder.kind !== "thread" || holder.thread.instanceId !== "default" || alive.has(allocation.allocationId)) continue;
      alive.set(allocation.allocationId, {
        id: allocation.allocationId, thread: Number(holder.thread.threadId.slice(1)), units: allocation.units!,
        grantedAt: allocation.grantedAt, deadlineAt: allocation.deadlineAt,
      });
    }
  };
  const check = (label: string, result: unknown, thread: number, consume: boolean) => {
    const shown = ((result as { endedCheckouts?: CheckoutUsageReport[] } | null)?.endedCheckouts ?? []);
    expect({ label, shown: shown.map((report) => report.allocationId) })
      .toEqual({ label, shown: pending[thread]!.map((hold) => hold.id) });
    for (const report of shown) {
      const hold = pending[thread]!.find((entry) => entry.id === report.allocationId)!;
      const endedAt = hold.releasedAt ?? hold.deadlineAt;
      expect({ label, ended: report.ended, endedAt: report.endedAt, heldMs: report.heldMs }).toEqual({
        label, ended: hold.releasedAt === undefined ? "expired" : "released", endedAt, heldMs: endedAt - hold.grantedAt,
      });
      if (report.note.includes("fewer than half")) {
        const average = (busyMsAt(endedAt) - busyMsAt(hold.grantedAt)) / (endedAt - hold.grantedAt);
        expect({ label, allocation: report.allocationId, average: average < hold.units / 2 })
          .toEqual({ label, allocation: report.allocationId, average: true });
      }
    }
    if (consume) pending[thread] = [];
  };

  try {
    observe();
    for (const [index, step] of steps.entries()) {
      const label = `${index}: ${JSON.stringify(step)}`;
      if (step.kind === "advance") {
        load.push({ at: clock, busy: step.busy });
        clock += step.seconds * 1_000;
      } else if (step.kind === "restart") {
        await local.close();
        // Ended but unobserved grants and pending reports die with it.
        for (const [id, hold] of alive) if (hold.deadlineAt <= clock) alive.delete(id);
        pending.fill([]);
        local = open("default");
        countPolls(local);
        handle = createResourceCheckoutToolHandler(local);
      } else if (step.kind === "peer") {
        if (peerGrant) {
          await handlePeer("resource_checkout_action", { action: { kind: "release", resourceId, ...peerGrant, idempotencyKey: `${label}-release` } }, caller(9));
          peerGrant = undefined;
        }
        const result = await handlePeer("resource_checkout_action", { action: {
          kind: "request", resourceId, idempotencyKey: label, purpose: "peer", units: step.units, expectedDurationMs: step.minutes * 60_000,
        } }, caller(9)) as { outcome: string; allocationId: string; generation: number };
        if (result.outcome === "granted") peerGrant = result;
      } else {
        const thread = step.thread;
        settle();
        if (step.kind === "request") {
          lastKey[thread] = label;
          const result = await handle("resource_checkout_action", { action: {
            kind: "request", resourceId, idempotencyKey: label, purpose: label, units: step.units, expectedDurationMs: step.minutes * 60_000,
          } }, caller(thread));
          check(label, result, thread, true);
        } else if (step.kind === "release") {
          const hold = [...alive.values()].find((entry) => entry.thread === thread);
          if (!hold) continue;
          const record = local.read().resources.find((entry) => entry.resourceId === resourceId)!
            .allocations.find((allocation) => allocation.allocationId === hold.id);
          if (!record) continue;
          const result = await handle("resource_checkout_action", { action: {
            kind: "release", resourceId, allocationId: hold.id, generation: record.generation, idempotencyKey: label,
          } }, caller(thread)) as { outcome: string };
          if (result.outcome === "accepted") {
            hold.releasedAt = clock;
            settle();
          }
          check(label, result, thread, false);
        } else {
          const key = lastKey[thread];
          if (!key) continue;
          const watching = [...alive.values()].some((entry) => entry.thread === thread);
          polls = 0;
          const result = await handle("resource_checkout_status", { resourceId, idempotencyKey: key }, caller(thread));
          if (!watching) expect({ label, polls }).toEqual({ label, polls: 0 });
          check(label, result, thread, false);
        }
      }
      observe();
    }
  } finally {
    await local.close();
    await peer.close();
  }
}

describe("ended checkout reports, modeled", () => {
  it("keeps a report a release showed until the next request delivers it", async () => {
    // A Code Mode script releases in `finally` and never reads the result.
    await replayUsage([
      { kind: "request", thread: 0, units: 4, minutes: 5 },
      { kind: "advance", seconds: 30, busy: 1 },
      { kind: "release", thread: 0 },
      { kind: "request", thread: 0, units: 4, minutes: 5 },
    ]);
  });

  it("makes no half-use claim from the part of a hold sampled after a restart", async () => {
    // Busy at 8 of 8 for 8 minutes, then a restart, then 2 idle minutes:
    // the samples alone average 0, but the whole hold averaged 6.4.
    await replayUsage([
      { kind: "request", thread: 0, units: 8, minutes: 10 },
      { kind: "advance", seconds: 300, busy: 8 },
      { kind: "advance", seconds: 180, busy: 8 },
      { kind: "restart" },
      { kind: "advance", seconds: 120, busy: 0 },
      { kind: "request", thread: 0, units: 1, minutes: 1 },
    ]);
  });

  it("observes nothing extra for a thread with no grant to watch", async () => {
    await replayUsage([
      { kind: "peer", units: 8, minutes: 5 },
      { kind: "request", thread: 1, units: 2, minutes: 5 },
      { kind: "status", thread: 1 },
    ]);
  });

  it("lists reports in the order their grants ended", async () => {
    // Shrunk from the generated property: a 2-minute hold granted before a
    // 1-minute one, both seen ended at the same observation, came back in
    // grant order.
    await replayUsage([
      { kind: "request", thread: 0, units: 1, minutes: 2 },
      { kind: "request", thread: 0, units: 1, minutes: 1 },
      { kind: "advance", seconds: 120, busy: 0 },
      { kind: "request", thread: 0, units: 1, minutes: 1 },
    ]);
  });

  it("delivers each ended grant once and claims only what the load proves", async () => {
    await fc.assert(fc.asyncProperty(fc.array(usageStepArb, { minLength: 4, maxLength: 30 }), replayUsage), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
