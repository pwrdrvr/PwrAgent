import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ResourceQueueOrder } from "@pwragent/shared/contracts/resource-checkouts";
import { latestBackfilledHeadStart, promoteQueue, ResourceCheckoutAuthority } from "../resource-checkout-authority";
import type {
  CheckoutActor, CheckoutDefinition, CheckoutDomainRecord, CheckoutGrant, CheckoutReceipt, CheckoutStore, CheckoutWaiter,
} from "../resource-checkout-storage";

/**
 * Rules the checkout queue keeps, whatever its queue order:
 *
 * - No requester holds part of a resource while it waits for more of it.
 *   Holding while waiting can stall every request behind it until the
 *   holder's deadline (observed on the machine CPU pool, 2026-11-24).
 * - So the queue always makes progress: once every holder that is not
 *   waiting releases, the head starts, with no deadline needed.
 *
 * And for `backfill`, against `fifo` from the same state, in the worst
 * case where nobody releases early and nothing new arrives:
 *
 * - One promotion delays the head by at most the wait it already had left,
 *   and never past the time it has waited as long as its own hold. So a
 *   request that spends at least half its hold beside the current holders
 *   can start, and one that would mostly run after them waits.
 * - However many promotions follow, the head starts by the later of its
 *   `fifo` start and the time it has waited as long as its own hold: once
 *   it has waited that long, only requests that cannot delay it start.
 * - A later request that fits now and keeps the head within that bound is
 *   started, rather than waiting behind the head.
 */

const RESOURCE = "machine:test:cpu";
const DURATION = 60_000;

function definition(capacity: number, queueOrder?: ResourceQueueOrder): CheckoutDefinition {
  return {
    resourceId: RESOURCE, canonicalKey: RESOURCE, displayName: "Test pool", kindLabel: "Machine compute",
    scope: "machine", capacity, counted: true, authorityId: RESOURCE, epoch: 1, maxHoldMs: 4 * 60 * 60_000,
    publication: "published", revision: 2, updatedAt: 1, ...(queueOrder ? { queueOrder } : {}),
  };
}

/** An in-memory store with the SQLite store's copy-on-read behavior. */
function memoryStore(): CheckoutStore {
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
  return { change: (apply) => apply(tx), read: tx.read, readAll: () => tx.list(), receipt: tx.receipt };
}

it("decodes one stored record per advertised checkout", () => {
  const store = memoryStore();
  let decoded = 0;
  const authority = new ResourceCheckoutAuthority({
    ...store,
    read(id) { const record = store.read(id); decoded += Number(!!record); return record; },
    readAll() { const records = store.readAll(); decoded += records.length; return records; },
  }, () => 1, () => "id");
  const keys = Array.from({ length: 8 }, (_, index) => `lab:r${index}`);
  for (const key of keys) authority.ensure({ ...definition(1), resourceId: key, canonicalKey: key });
  decoded = 0;
  for (const key of keys) expect(authority.records(key)[0]?.definition.resourceId).toBe(key);
  expect(decoded).toBe(keys.length);
});

const ACTORS: CheckoutActor[] = ["a", "b", "c"].map((key) => ({
  key: `thread:claude:${key}`,
  holder: { kind: "thread", thread: { backend: "claude", threadId: key, title: key } },
  manage: false,
}));

type Step =
  | { kind: "request"; actor: number; units: number; minutes: number }
  | { kind: "release"; actor: number }
  | { kind: "cancel"; actor: number }
  | { kind: "advance"; minutes: number };

const stepArb = (capacity: number): fc.Arbitrary<Step> => fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("request" as const), actor: fc.nat({ max: 2 }),
    units: fc.integer({ min: 1, max: capacity }), minutes: fc.integer({ min: 1, max: 30 }),
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("release" as const), actor: fc.nat({ max: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), actor: fc.nat({ max: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("advance" as const), minutes: fc.integer({ min: 1, max: 20 }) }) },
);

const runArb = fc.integer({ min: 2, max: 18 }).chain((capacity) => fc.record({
  capacity: fc.constant(capacity),
  queueOrder: fc.constantFrom<ResourceQueueOrder>("fifo", "backfill"),
  steps: fc.array(stepArb(capacity), { minLength: 10, maxLength: 60 }),
}));

/** Replays the steps through the real authority and yields the record after each. */
function* replay(capacity: number, queueOrder: ResourceQueueOrder, steps: Step[]): Generator<CheckoutDomainRecord & { now: number }> {
  let now = 1;
  let ids = 0;
  const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => `id-${++ids}`);
  authority.ensure(definition(capacity, queueOrder));
  const record = () => authority.records(RESOURCE)[0]!;
  for (const [index, step] of steps.entries()) {
    const key = `step-${index}`;
    if (step.kind === "request") {
      authority.perform(ACTORS[step.actor]!, {
        kind: "request", resourceId: RESOURCE, idempotencyKey: key, purpose: key,
        units: step.units, expectedDurationMs: step.minutes * 60_000,
      });
    } else if (step.kind === "release") {
      const actor = ACTORS[step.actor]!;
      const grant = record().grants.find((entry) => entry.actor.key === actor.key);
      if (grant) {
        authority.perform(actor, {
          kind: "release", resourceId: RESOURCE, idempotencyKey: key, allocationId: grant.id, generation: grant.generation,
        });
      }
    } else if (step.kind === "cancel") {
      const actor = ACTORS[step.actor]!;
      const entry = record().queue.find((waiter) => waiter.actor.key === actor.key);
      if (entry) authority.perform(actor, { kind: "cancel_request", resourceId: RESOURCE, idempotencyKey: key, queueEntryId: entry.id });
    } else {
      now += step.minutes * 60_000;
    }
    yield { ...record(), now };
  }
}

describe("checkout queue progress", () => {
  it("never lets a requester hold part of a resource while it waits for more", () => {
    fc.assert(fc.property(runArb, ({ capacity, queueOrder, steps }) => {
      for (const state of replay(capacity, queueOrder, steps)) {
        const waiting = new Set(state.queue.map((entry) => entry.actor.key));
        expect(state.grants.filter((grant) => waiting.has(grant.actor.key))).toEqual([]);
        expect(waiting.size).toBe(state.queue.length);
      }
    }));
  });

  it("starts the head once every holder that is not waiting releases, without a deadline", () => {
    fc.assert(fc.property(runArb, ({ capacity, queueOrder, steps }) => {
      for (const state of replay(capacity, queueOrder, steps)) {
        const head = state.queue[0];
        if (!head) continue;
        const waiting = new Set(state.queue.map((entry) => entry.actor.key));
        const after: CheckoutDomainRecord = structuredClone({
          definition: state.definition, generation: state.generation,
          grants: state.grants.filter((grant) => waiting.has(grant.actor.key)), queue: state.queue,
        });
        promoteQueue(after, state.now);
        expect(after.grants.map((grant) => grant.id)).toContain(head.id);
      }
    }));
  });

  it("refuses more for a holder that can't start at once, and says to release first", () => {
    let now = 1;
    const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => `id-${now++}`);
    authority.ensure(definition(18, "fifo"));
    const [a, b] = ACTORS;
    const ask = (actor: CheckoutActor, key: string, units: number) => authority.perform(actor!, {
      kind: "request", resourceId: RESOURCE, idempotencyKey: key, purpose: key, units, expectedDurationMs: 15 * 60_000,
    });
    // The live case: a thread holds 4 slots, another wants 16, and the first asks for 16 more.
    expect(ask(a!, "lint", 4)).toMatchObject({ outcome: "granted" });
    // More that starts at once is fine: the holder isn't left waiting.
    expect(ask(a!, "typecheck", 2)).toMatchObject({ outcome: "granted" });
    expect(ask(b!, "suite", 16)).toMatchObject({ outcome: "queued" });
    expect(ask(a!, "more", 12)).toMatchObject({ outcome: "rejected", reason: "policy", message: expect.stringMatching(/Release what it holds/) });
    expect(ask(b!, "again", 1)).toMatchObject({ outcome: "rejected", message: expect.stringMatching(/already has a request queued/) });
  });

  it("doesn't count a released job's draining grant as held: it ends without the requester", () => {
    let now = 1;
    const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => `id-${now++}`);
    authority.ensure(definition(18, "fifo"));
    const [a, b] = ACTORS;
    const granted = authority.perform(a!, {
      kind: "request", resourceId: RESOURCE, idempotencyKey: "setup", purpose: "setup", units: 4, expectedDurationMs: 15 * 60_000,
    });
    if (granted.outcome !== "granted") throw new Error("Expected a grant.");
    const token = { resourceId: RESOURCE, allocationId: granted.allocationId, generation: granted.generation, epoch: 1 };
    expect(authority.bindJob(a!, token, { id: "job-1", executor: "local" })).toBe(true);
    expect(authority.perform(a!, { kind: "release", resourceId: RESOURCE, idempotencyKey: "done", allocationId: token.allocationId, generation: token.generation }))
      .toMatchObject({ outcome: "accepted" });
    expect(authority.records(RESOURCE)[0]!.grants[0]).toMatchObject({ state: "draining", units: 4 });
    expect(authority.perform(b!, {
      kind: "request", resourceId: RESOURCE, idempotencyKey: "suite", purpose: "suite", units: 16, expectedDurationMs: 30 * 60_000,
    })).toMatchObject({ outcome: "queued" });
    // Still draining, it can't start: queued, not refused as hold-and-wait.
    expect(authority.perform(a!, {
      kind: "request", resourceId: RESOURCE, idempotencyKey: "next", purpose: "next", units: 8, expectedDurationMs: 10 * 60_000,
    })).toMatchObject({ outcome: "queued" });
  });
});

/** A counted pool after promotion under `fifo`: holders fit, and the head (if any) does not. */
const blockedArb = fc.integer({ min: 2, max: 24 }).chain((capacity) => fc.record({
  capacity: fc.constant(capacity),
  held: fc.array(fc.record({ units: fc.integer({ min: 1, max: capacity }), minutes: fc.integer({ min: 1, max: 60 }) }), { minLength: 1, maxLength: 5 }),
  queued: fc.array(fc.record({ units: fc.integer({ min: 1, max: capacity }), minutes: fc.integer({ min: 1, max: 60 }) }), { minLength: 1, maxLength: 8 }),
})).map(({ capacity, held, queued }): CheckoutDomainRecord => {
  const now = 0;
  const grants: CheckoutGrant[] = [];
  let used = 0;
  for (const [index, entry] of held.entries()) {
    if (used + entry.units > capacity) continue;
    used += entry.units;
    grants.push({
      id: `g${index}`, actor: ACTORS[index % 3]!, purpose: "held", units: entry.units, durationMs: entry.minutes * 60_000,
      requestedAt: now, generation: index + 1, grantedAt: now, renewals: 0, deadlineAt: now + entry.minutes * 60_000, state: "granted",
    });
  }
  const queue: CheckoutWaiter[] = queued.map((entry, index) => ({
    id: `q${index}`, actor: ACTORS[index % 3]!, purpose: "queued", units: entry.units,
    durationMs: entry.minutes * 60_000, requestedAt: now,
  }));
  const record: CheckoutDomainRecord = { definition: definition(capacity, "fifo"), generation: grants.length, grants, queue };
  promoteQueue(record, now);
  return record;
});

/** When `headId` starts if no grant ends before its deadline and nothing new arrives. */
function worstCaseStart(record: CheckoutDomainRecord, headId: string, now: number): number {
  const state = structuredClone(record);
  let at = now;
  for (let step = 0; step < 1_000; step++) {
    promoteQueue(state, at);
    if (state.grants.some((grant) => grant.id === headId)) return at;
    at = Math.min(...state.grants.map((grant) => grant.deadlineAt));
    state.grants = state.grants.filter((grant) => grant.deadlineAt > at);
  }
  throw new Error("The head never started.");
}

/** When the head could start if every grant ended at its deadline. */
function guaranteedStart(record: CheckoutDomainRecord, units: number): number {
  const free = record.definition.capacity - record.grants.reduce((sum, grant) => sum + grant.units, 0);
  let projected = free;
  for (const grant of [...record.grants].sort((a, b) => a.deadlineAt - b.deadlineAt)) {
    projected += grant.units;
    if (projected >= units) return grant.deadlineAt;
  }
  throw new Error("The head can never start.");
}

describe("backfill", () => {
  it("delays the head by at most its remaining wait, and never past its own hold", () => {
    fc.assert(fc.property(blockedArb, (fifo) => {
      const head = fifo.queue[0];
      fc.pre(head !== undefined);
      const fifoStart = guaranteedStart(fifo, head!.units);
      const backfill = structuredClone(fifo);
      backfill.definition.queueOrder = "backfill";
      promoteQueue(backfill, 0);
      expect(backfill.queue[0]?.id).toBe(head!.id);
      const bound = Math.max(fifoStart, Math.min(2 * fifoStart, head!.requestedAt + head!.durationMs));
      expect(guaranteedStart(backfill, head!.units)).toBeLessThanOrEqual(bound);
      expect(worstCaseStart(backfill, head!.id, 0)).toBeLessThanOrEqual(
        Math.max(worstCaseStart(fifo, head!.id, 0), head!.requestedAt + head!.durationMs),
      );
    }));
  });

  it("starts every later request that fits now and keeps the head within the bound", () => {
    fc.assert(fc.property(blockedArb, (fifo) => {
      const head = fifo.queue[0];
      fc.pre(head !== undefined);
      const latest = latestBackfilledHeadStart(guaranteedStart(fifo, head!.units), 0, head!);
      const backfill = structuredClone(fifo);
      backfill.definition.queueOrder = "backfill";
      promoteQueue(backfill, 0);
      const free = backfill.definition.capacity - backfill.grants.reduce((sum, grant) => sum + grant.units, 0);
      for (const entry of backfill.queue.slice(1)) {
        if (entry.units > free) continue;
        const trial = structuredClone(backfill);
        trial.grants.push({ ...entry, generation: 0, grantedAt: 0, renewals: 0, deadlineAt: entry.durationMs, state: "granted" });
        expect(guaranteedStart(trial, head!.units)).toBeGreaterThan(latest);
      }
    }));
  });

  /** 18 slots, a holder with `left` minutes to go, the whole pool waiting, and one later request. */
  function liveCase(left: number, later: { units: number; minutes: number }, headWaited = 0): CheckoutDomainRecord {
    const now = headWaited * DURATION;
    const record: CheckoutDomainRecord = {
      definition: definition(18, "backfill"), generation: 1, queue: [],
      grants: [{
        id: "study", actor: ACTORS[0]!, purpose: "study", units: 4, durationMs: 30 * DURATION, requestedAt: 0,
        generation: 1, grantedAt: 0, renewals: 0, deadlineAt: now + left * DURATION, state: "granted",
      }],
    };
    record.queue.push(
      { id: "bench", actor: ACTORS[1]!, purpose: "bench", units: 18, durationMs: 20 * DURATION, requestedAt: 0 },
      { id: "later", actor: ACTORS[2]!, purpose: "later", units: later.units, durationMs: later.minutes * DURATION, requestedAt: now },
    );
    promoteQueue(record, now);
    return record;
  }

  it.each([
    { left: 8, later: { units: 4, minutes: 12 }, starts: true, why: "two-thirds of it runs beside the holder" },
    { left: 4, later: { units: 4, minutes: 20 }, starts: false, why: "it would mostly run after the holder" },
    { left: 10, later: { units: 4, minutes: 10 }, starts: true, why: "it ends with the holder and can't delay the head" },
    { left: 10, later: { units: 8, minutes: 20 }, starts: true, why: "it delays the head by the 10 minutes the head has left" },
    { left: 10, later: { units: 8, minutes: 21 }, starts: false, why: "it would delay the head by more than the wait it has left" },
  ])("with $left minutes left, $later.units slots for $later.minutes minutes: starts=$starts ($why)", ({ left, later, starts }) => {
    const record = liveCase(left, later);
    expect(record.grants.map((grant) => grant.id)).toEqual(starts ? ["study", "later"] : ["study"]);
    expect(record.queue[0]!.id).toBe("bench");
  });

  it("starts only requests that can't delay the head once it has waited as long as its own hold", () => {
    // The head asked for 20 minutes and has waited 20; the holder has 8 left.
    expect(liveCase(8, { units: 4, minutes: 12 }, 20).grants.map((grant) => grant.id)).toEqual(["study"]);
    expect(liveCase(8, { units: 4, minutes: 8 }, 20).grants.map((grant) => grant.id)).toEqual(["study", "later"]);
    // Waited 5 with 8 left, its remaining wait would let it slip to 21
    // minutes, but its own 20-minute hold caps the slip at 20.
    expect(liveCase(8, { units: 4, minutes: 15 }, 5).grants.map((grant) => grant.id)).toEqual(["study", "later"]);
    expect(liveCase(8, { units: 4, minutes: 16 }, 5).grants.map((grant) => grant.id)).toEqual(["study"]);
  });

  it("starts a small request beside a blocked whole-pool head on the live pool's numbers", () => {
    const record = structuredClone({
      definition: definition(18, "backfill"), generation: 1, queue: [] as CheckoutWaiter[],
      grants: [{
        id: "lint", actor: ACTORS[0]!, purpose: "lint", units: 4, durationMs: 15 * 60_000, requestedAt: 0,
        generation: 1, grantedAt: 0, renewals: 0, deadlineAt: 15 * 60_000, state: "granted",
      }] as CheckoutGrant[],
    });
    record.queue.push(
      { id: "suite", actor: ACTORS[1]!, purpose: "suite", units: 16, durationMs: DURATION * 30, requestedAt: 0 },
      { id: "focused", actor: ACTORS[2]!, purpose: "focused", units: 2, durationMs: DURATION * 10, requestedAt: 0 },
    );
    promoteQueue(record, 0);
    // 14 free: the suite needs 16 and waits for the lint's 4 at 15m; the
    // focused run needs 2 for 10m, ends first, and starts now.
    expect(record.queue.map((entry) => entry.id)).toEqual(["suite"]);
    expect(record.grants.map((grant) => grant.id)).toEqual(["lint", "focused"]);
  });
});

/**
 * The backfill bound as a model, independent of `promoteQueue`: the head's
 * baseline start counts only grants it would wait for without any backfill.
 * Backfilled grants a request admits may move the head's guaranteed start
 * to no later than the baseline plus the wait the head had left at the
 * baseline, capped at the time it has waited as long as its own hold.
 */
const SEQUENCE_ACTORS: CheckoutActor[] = Array.from({ length: 8 }, (_, index) => ({
  key: `thread:claude:s${index}`,
  holder: { kind: "thread", thread: { backend: "claude", threadId: `s${index}`, title: `s${index}` } },
  manage: false,
}));

type SequenceStep =
  | { kind: "request"; actor: number; units: number; minutes: number }
  | { kind: "release"; actor: number }
  | { kind: "cancel"; actor: number }
  | { kind: "advance"; minutes: number };

const sequenceArb = fc.integer({ min: 4, max: 18 }).chain((capacity) => fc.record({
  capacity: fc.constant(capacity),
  steps: fc.array(fc.oneof(
    { weight: 6, arbitrary: fc.record({
      kind: fc.constant("request" as const), actor: fc.nat({ max: SEQUENCE_ACTORS.length - 1 }),
      units: fc.integer({ min: 1, max: capacity }), minutes: fc.integer({ min: 1, max: 40 }),
    }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("release" as const), actor: fc.nat({ max: SEQUENCE_ACTORS.length - 1 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("cancel" as const), actor: fc.nat({ max: SEQUENCE_ACTORS.length - 1 }) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("advance" as const), minutes: fc.integer({ min: 1, max: 10 }) }) },
  ), { minLength: 4, maxLength: 40 }),
}));

/** When `units` could start if every listed grant ended at its deadline. */
function modelStart(grants: readonly Pick<CheckoutGrant, "units" | "deadlineAt">[], free: number, units: number, now: number): number | undefined {
  if (free >= units) return now;
  let projected = free;
  for (const grant of [...grants].sort((a, b) => a.deadlineAt - b.deadlineAt)) {
    projected += grant.units;
    if (projected >= units) return grant.deadlineAt;
  }
  return undefined;
}

function checkBackfillBound(before: CheckoutDomainRecord, after: CheckoutDomainRecord, now: number, label: string): void {
  const capacity = after.definition.capacity;
  const used = (grants: readonly CheckoutGrant[]) => grants.reduce((sum, grant) => sum + grant.units, 0);
  expect(used(after.grants), label).toBeLessThanOrEqual(capacity);
  const head = after.queue[0];
  if (!head) return;
  const fifo = after.grants.filter((grant) => !grant.backfilled);
  const baseline = modelStart(fifo, capacity - used(fifo), head.units, now)!;
  const latest = Math.max(baseline, Math.min(baseline + (baseline - now), head.requestedAt + head.durationMs));
  const startWith = (grants: readonly CheckoutGrant[]) => modelStart(grants, capacity - used(grants), head.units, now)!;
  const start = startWith(after.grants);
  // Grants this step admitted beside a head that was already waiting.
  const earlier = new Set(before.grants.map((grant) => grant.id));
  const admitted = after.grants.filter((grant) => grant.backfilled && !earlier.has(grant.id));
  if (admitted.length && before.queue[0]?.id === head.id) {
    const without = startWith(after.grants.filter((grant) => !admitted.includes(grant)));
    expect({ label, start }, "backfill moved the head past its bound").toEqual({ label, start: Math.min(start, Math.max(without, latest)) });
  }
  // Every later request that fits and stays within the bound was started.
  for (const entry of after.queue.slice(1)) {
    if (entry.units > capacity - used(after.grants)) continue;
    const trial = startWith([...after.grants, { ...entry, generation: 0, grantedAt: now, renewals: 0, deadlineAt: now + entry.durationMs, state: "granted" }]);
    expect({ label, entry: entry.id, waits: trial > Math.max(start, latest) }).toEqual({ label, entry: entry.id, waits: true });
  }
}

function replaySequence(capacity: number, steps: SequenceStep[]): void {
  let now = 1;
  let ids = 0;
  const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => `id-${++ids}`);
  authority.ensure(definition(capacity, "backfill"));
  const record = () => authority.records(RESOURCE)[0]!;
  for (const [index, step] of steps.entries()) {
    const before = structuredClone(record());
    const key = `step-${index}`;
    const actor = step.kind === "advance" ? undefined : SEQUENCE_ACTORS[step.actor]!;
    if (step.kind === "request") {
      authority.perform(actor!, {
        kind: "request", resourceId: RESOURCE, idempotencyKey: key, purpose: key,
        units: step.units, expectedDurationMs: step.minutes * 60_000,
      });
    } else if (step.kind === "release") {
      const grant = before.grants.find((entry) => entry.actor.key === actor!.key);
      if (grant) authority.perform(actor!, { kind: "release", resourceId: RESOURCE, idempotencyKey: key, allocationId: grant.id, generation: grant.generation });
    } else if (step.kind === "cancel") {
      const entry = before.queue.find((waiter) => waiter.actor.key === actor!.key);
      if (entry) authority.perform(actor!, { kind: "cancel_request", resourceId: RESOURCE, idempotencyKey: key, queueEntryId: entry.id });
    } else {
      now += step.minutes * 60_000;
    }
    checkBackfillBound(before, record(), now, `${index}: ${JSON.stringify(step)}`);
  }
}

describe("backfill across a sequence of requests", () => {
  it("keeps the head within one bound however many requests backfill one after another", () => {
    // 18 slots, 4 held with 4 minutes left, the whole pool waiting for 30
    // minutes. Each later request alone stays within the bound measured
    // from the head's start after the one before it, so bounding each
    // against the current start lets 8, then 16, then 20 minutes in: the
    // head waits 20 minutes, not the 8 its 4-minute wait allows.
    replaySequence(18, [
      { kind: "request", actor: 0, units: 4, minutes: 4 },
      { kind: "request", actor: 1, units: 18, minutes: 30 },
      { kind: "request", actor: 2, units: 4, minutes: 8 },
      { kind: "request", actor: 3, units: 4, minutes: 16 },
      { kind: "request", actor: 4, units: 4, minutes: 20 },
    ]);
  });

  it("keeps a holder from chaining its own short holds past the head's bound", () => {
    // Shrunk from the generated property: one holder adds a slot for 3
    // minutes, then another for 5, each within the bound measured from the
    // start the one before it set, until the whole-pool head waits 5 minutes
    // instead of 4.
    replaySequence(6, [
      { kind: "request", actor: 0, units: 1, minutes: 2 },
      { kind: "request", actor: 1, units: 6, minutes: 5 },
      { kind: "request", actor: 0, units: 1, minutes: 3 },
      { kind: "request", actor: 0, units: 1, minutes: 5 },
    ]);
  });

  it("holds the bound and starts every request within it, across generated sequences", () => {
    fc.assert(fc.property(sequenceArb, ({ capacity, steps }) => replaySequence(capacity, steps)), {
      numRuns: Number(process.env.MBT_RUNS ?? 30),
    });
  });
});

describe("a queue order change", () => {
  it("starts what a new backfill order allows as soon as the definition changes", () => {
    let now = 1;
    const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => `id-${now++}`);
    const external = (revision: number, queueOrder?: ResourceQueueOrder): CheckoutDefinition => ({
      ...definition(18, queueOrder), scope: "federation", revision,
    });
    authority.ensure(external(1, "fifo"));
    const ask = (actor: CheckoutActor, key: string, units: number, minutes: number) => authority.perform(actor, {
      kind: "request", resourceId: RESOURCE, idempotencyKey: key, purpose: key, units, expectedDurationMs: minutes * 60_000,
    });
    expect(ask(ACTORS[0]!, "lint", 4, 15)).toMatchObject({ outcome: "granted" });
    expect(ask(ACTORS[1]!, "suite", 16, 30)).toMatchObject({ outcome: "queued" });
    expect(ask(ACTORS[2]!, "focused", 2, 10)).toMatchObject({ outcome: "queued" });
    authority.ensure(external(2, "backfill"));
    expect(authority.records(RESOURCE)[0]!.queue.map((entry) => entry.purpose)).toEqual(["suite"]);
  });
});

it("keeps Factory gateways in the same capacity budget and never revives a closed reservation", () => {
  const operation = fc.record({
    action: fc.constantFrom("reserve" as const, "release" as const, "status" as const, "advance" as const),
    gateway: fc.nat({ max: 3 }),
    key: fc.nat({ max: 4 }),
  });
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 8 }), fc.nat({ max: 10 }),
    fc.array(operation, { minLength: 8, maxLength: 35, size: "max" }),
    (capacity, initialOrdinary, operations) => {
      let now = 0;
      let id = 0;
      const ordinary = Math.min(capacity, initialOrdinary);
      const authority = new ResourceCheckoutAuthority(memoryStore(), () => now, () => String(++id));
      authority.ensure(definition(capacity));
      if (ordinary) authority.perform(ACTORS[0]!, {
        kind: "request", resourceId: RESOURCE, idempotencyKey: "test-hold", purpose: "Test suite",
        expectedDurationMs: DURATION, units: ordinary,
      });

      const expected = new Map<string, Map<number, number | null>>();
      const hold = 30 * DURATION;
      for (const step of operations) {
        if (step.action === "advance") {
          now += 15 * DURATION;
          continue;
        }
        const gateway = String(step.gateway);
        const reservations = expected.get(gateway) ?? new Map<number, number | null>();
        expected.set(gateway, reservations);
        const used = (): number => (now < DURATION ? ordinary : 0)
          + [...expected.values()].flatMap((items) => [...items.values()]).filter((until) => until !== null && until > now).length;

        if (step.action === "release") reservations.set(step.key, null);
        if (step.action === "reserve" && !reservations.has(step.key)) {
          const hasSlot = [...reservations.values()].some((until) => until !== null && until > now);
          reservations.set(step.key, !hasSlot && used() < capacity ? now + hold : null);
        }
        const expires = reservations.get(step.key);
        const receipt = authority.factoryCpu(gateway, { action: step.action, resourceId: RESOURCE, requestId: String(step.key) });
        expect(receipt?.state ?? "absent").toBe(expires === undefined ? "absent" : expires !== null && expires > now ? "granted" : "ended");
        const pool = authority.records(RESOURCE)[0]!;
        expect(pool.queue).toHaveLength(0);
        expect(pool.grants.reduce((sum, grant) => sum + grant.units, 0)).toBe(used());
      }
    },
  ));
});
