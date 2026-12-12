import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { promoteQueue } from "@pwragent/owner-core/resource-checkout-authority";
import type {
  CheckoutActor, CheckoutDomainRecord, CheckoutGrant, CheckoutReceipt, CheckoutStore,
} from "@pwragent/owner-core/resource-checkout-storage";
import type { ResourceAuthority, ResourceQueueOrder } from "@pwragent/shared/contracts/resource-checkouts";
import { projectCheckoutDomain } from "../resource-checkouts/checkout-projection";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { usageChart } from "../../renderer/src/features/resources/resource-usage";
import { queueEntryHold } from "../../renderer/src/features/resources/resource-wait";

/**
 * Two models of what the Resources screen shows, each against the layer
 * that decides it:
 *
 * - A queued request's hold names why the real scheduler (owner-core
 *   `promoteQueue`) leaves it waiting. For a request that fits beside a
 *   waiting head, the oracle adds a 1 ms probe request to the settled
 *   queue: if even that cannot start, nothing can be backfilled, which the
 *   hold must call a managed-job wait, not a delay bound. A recovery stops
 *   everything, which every hold must say.
 * - The busy line's bar for each 30-second bucket is the machine's true
 *   average load over the sampled part of that bucket, from the service's
 *   samples through `read()` to `usageChart`, with no bar off by one.
 */

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const RESOURCE = "machine:host:cpu";
const ACTOR: CheckoutActor = { key: "viewer", holder: { kind: "operator", label: "Operator" }, manage: true };
const AUTHORITY: ResourceAuthority = {
  authorityId: RESOURCE, kind: "machine_broker", label: "This machine", endpointLabel: "local", epoch: 1, status: "reachable",
};

type GrantKind = "plain" | "active" | "draining" | "recovery";

const queueArb = fc.integer({ min: 2, max: 18 }).chain((capacity) => fc.record({
  capacity: fc.constant(capacity),
  queueOrder: fc.constantFrom<ResourceQueueOrder>("backfill", "fifo"),
  grants: fc.array(fc.record({
    kind: fc.constantFrom<GrantKind>("plain", "plain", "active", "draining", "recovery"),
    units: fc.integer({ min: 1, max: capacity }),
    minutesLeft: fc.integer({ min: 1, max: 60 }),
  }), { maxLength: 5 }),
  queue: fc.array(fc.record({
    units: fc.integer({ min: 1, max: capacity }),
    minutes: fc.integer({ min: 1, max: 60 }),
    waited: fc.integer({ min: 0, max: 60 }),
  }), { minLength: 2, maxLength: 5 }),
}));

type QueueInput = {
  capacity: number;
  queueOrder: ResourceQueueOrder;
  grants: { kind: GrantKind; units: number; minutesLeft: number }[];
  queue: { units: number; minutes: number; waited: number }[];
};

function settledRecord({ capacity, queueOrder, grants, queue }: QueueInput): CheckoutDomainRecord {
  const record: CheckoutDomainRecord = {
    definition: {
      resourceId: RESOURCE, canonicalKey: RESOURCE, displayName: "This machine", kindLabel: "Machine compute",
      scope: "machine", capacity, counted: true, authorityId: RESOURCE, epoch: 1, maxHoldMs: 4 * 60 * MIN,
      publication: "published", revision: 2, updatedAt: NOW, queueOrder,
    },
    generation: 0, grants: [], queue: [],
  };
  let used = 0;
  for (const [index, grant] of grants.entries()) {
    if (used + grant.units > capacity) continue;
    used += grant.units;
    const state = grant.kind === "plain" ? "granted" : grant.kind === "recovery" ? "recovery_required" : grant.kind;
    record.grants.push({
      id: `g${index}`, actor: { ...ACTOR, key: `holder-${index}` }, purpose: "held", units: grant.units, durationMs: 60 * MIN,
      requestedAt: NOW - 30 * MIN, generation: index + 1, grantedAt: NOW - 30 * MIN, renewals: 0,
      deadlineAt: NOW + grant.minutesLeft * MIN, state,
      ...(grant.kind === "plain" ? {} : { job: { id: `job-${index}`, executor: "local" } }),
    } satisfies CheckoutGrant);
  }
  record.queue = queue.map((entry, index) => ({
    id: `q${index}`, actor: { ...ACTOR, key: `waiter-${index}` }, purpose: "queued", units: entry.units,
    durationMs: entry.minutes * MIN, requestedAt: NOW - entry.waited * MIN,
  }));
  promoteQueue(record, NOW);
  return record;
}

/** Whether the scheduler would start a 1 ms request of `units` beside the settled queue. */
function probeStarts(record: CheckoutDomainRecord, units: number): boolean {
  const trial = structuredClone(record);
  trial.queue.push({ id: "probe", actor: { ...ACTOR, key: "probe" }, purpose: "probe", units, durationMs: 1, requestedAt: NOW });
  promoteQueue(trial, NOW);
  return trial.grants.some((grant) => grant.id === "probe");
}

describe("queue holds against the scheduler", () => {
  it("names the wait the scheduler imposes on every queued request", () => {
    fc.assert(fc.property(queueArb, (input) => {
      const record = settledRecord(input);
      const resource = projectCheckoutDomain(record, ACTOR, AUTHORITY);
      const free = record.definition.capacity - record.grants.reduce((sum, grant) => sum + grant.units, 0);
      const recovery = record.grants.some((grant) => grant.state === "recovery_required");
      for (const entry of resource.queue) {
        const queued = record.queue[entry.position - 1]!;
        const fits = queued.units <= free;
        const expected = recovery ? "recovery"
          : entry.position === 1 ? (fits ? "pending" : "capacity")
          : fits && input.queueOrder === "backfill" && !probeStarts(record, queued.units) ? "managed"
          : "order";
        expect({ entry: entry.position, reason: queueEntryHold(resource, entry).reason }).toEqual({ entry: entry.position, reason: expected });
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });
});

function memoryStore(): CheckoutStore & { close(): void } {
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

type LoadStep = { seconds: number; busy: number };

async function replayBusy(start: number, steps: readonly LoadStep[]): Promise<void> {
  const cpus = 8;
  let clock = start;
  const load: { at: number; busy: number }[] = [{ at: start, busy: 0 }];
  const busyMsAt = (t: number) => {
    let total = 0;
    for (const [index, segment] of load.entries()) {
      const end = Math.min(t, load[index + 1]?.at ?? Infinity);
      if (end > segment.at) total += (end - segment.at) * segment.busy;
    }
    return total;
  };
  const service = new DesktopResourceCheckoutService({
    viewer: { instanceId: "default", instanceLabel: "Studio", profile: "default", machineId: "host" },
    machineStore: memoryStore(), machineCpuCount: cpus,
    readCpuTimes: () => ({ busyMs: busyMsAt(clock), totalMs: (clock - start) * cpus, cpuCount: cpus }),
    bindings: [], now: () => clock, requestPeer: async () => { throw new Error("Offline"); }, warn: () => {},
  });
  try {
    // The first read is the first sample: nothing before it is known.
    service.read();
    const sampledFrom = clock;
    for (const step of steps) {
      load.push({ at: clock, busy: step.busy });
      clock += step.seconds * 1_000;
      service.read();
    }
    const snapshot = service.read();
    const resource = snapshot.resources.find((entry) => entry.resourceId === service.localMachineResourceId())!;
    const chart = usageChart(resource, snapshot.observedAt)!;
    for (const bar of chart.bars) {
      const from = Math.max(bar.startAt, sampledFrom);
      const to = Math.min(bar.endAt, clock);
      if (to <= from) {
        expect({ bar: bar.startAt, busy: bar.busyCpus }).toEqual({ bar: bar.startAt, busy: undefined });
        continue;
      }
      const average = (busyMsAt(to) - busyMsAt(from)) / (to - from);
      expect({ bar: bar.startAt, sampled: bar.busyCpus !== undefined }).toEqual({ bar: bar.startAt, sampled: true });
      expect(Math.abs(bar.busyCpus! - average)).toBeLessThanOrEqual(0.05 + 1e-9);
    }
  } finally {
    await service.close();
  }
}

describe("busy line through the snapshot", () => {
  it("puts each bucket's true sampled average on its own bar", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 29_999 }),
      fc.array(fc.record({ seconds: fc.integer({ min: 1, max: 400 }), busy: fc.integer({ min: 0, max: 8 }) }), { minLength: 1, maxLength: 20 }),
      (offset, steps) => replayBusy(NOW + offset, steps),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
  });
});
