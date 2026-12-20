import fc from "fast-check";
import { expect, it } from "vitest";
import { createSetupProposalService, type SetupRecord, type SetupStore } from "@pwragent/owner-core/setup-proposal-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { caller, fixture, project } from "./helpers/setup-proposal-fixture";

// The service sees independent snapshots just as it would from separate SQLite
// reads. Every successful terminal transition has one durable report intent.
async function batch(size: number, interrupted: number) {
  const rows = new Map<string, SetupRecord>();
  const reports: string[] = [];
  let visits = 0;
  const store: SetupStore = {
    get(id) { return structuredClone(rows.get(id)); },
    latest() { return undefined; },
    list() {
      visits += rows.size;
      return structuredClone(Array.from(rows.values()));
    },
    write(row, enqueue) {
      const id = row.proposal.id;
      if ((rows.get(id)?.sequence ?? 0) + 1 !== row.sequence) return false;
      rows.set(id, structuredClone(row));
      if (enqueue) reports.push(id);
      return true;
    },
  };
  const f = fixture(store);
  const template = await f.requester.request(caller, project);
  rows.clear();
  for (let i = 0; i < size; i++) {
    const id = String(i);
    rows.set(id, {
      machineId: "machine", sequence: 1, applyingPid: i < interrupted ? 123 : undefined,
      proposal: { ...template, id, status: i < interrupted ? "applying" : "pending",
        plan: { ...template.plan, projectKey: project + i }, origin: { backend: "codex", threadId: id } },
    });
  }
  f.ports.alive = () => false;
  return { ...f, template, reports, visits: () => visits };
}

async function projectionCost(size: number, observers: number) {
  const clock = createSimulatedClock();
  try {
    const f = await batch(size, 0);
    clock.set(f.template.expiresAt);
    const refreshes: Promise<unknown>[] = [];
    for (let j = 0; j < observers; j++) {
      // Match the desktop subscriber, which re-reads after the recovery port.
      f.operator.subscribe(() => { refreshes.push(Promise.resolve().then(() => f.operator.list())); });
    }
    await f.operator.list();
    await Promise.all(refreshes);
    expect(f.reports).toHaveLength(size);
    expect(f.effects.wakes).toHaveLength(size);
    expect(refreshes.length).toBeGreaterThanOrEqual(observers);
    return f.visits();
  } finally {
    clock.restore();
  }
}

it("scans the approval projection once per observer for a simultaneous expiry batch", async () => {
  const dimensions = [[8, 1], [16, 1], [32, 1], [8, 2], [8, 4], [16, 2], [32, 4]] as const;
  const visits = [];
  for (const [size, observers] of dimensions) visits.push(await projectionCost(size, observers));
  expect(visits).toEqual(dimensions.map(([size, observers]) => size * (1 + observers)));
});

async function replay(s: fc.Scheduler, size: number, interrupted: number, viewers: number, jump: number) {
  const clock = createSimulatedClock();
  try {
    const f = await batch(size, interrupted);
    clock.jump(jump);
    const due = clock.now() < f.template.createdAt || clock.now() >= f.template.expiresAt;
    const { ports } = f;
    ports.candidate = s.scheduleFunction(ports.candidate);
    ports.resume = s.scheduleFunction(ports.resume);
    const peer = createSetupProposalService(ports);
    const expected = Array.from({ length: size }, (_, i) => i < interrupted ? "failed" : due ? "expired" : "pending");
    const trace = async () => {
      const results = await Promise.allSettled(Array.from({ length: viewers }, async (_, i) => {
        await s.schedule(Promise.resolve(), "read approvals");
        return (i % 2 ? peer : f).operator.list();
      }));
      for (const result of results) {
        expect(result.status === "fulfilled" ? result.value.map(p => p.status) : String(result.reason)).toEqual(expected);
      }
      const completed = expected.flatMap((status, i) => status === "pending" ? [] : [String(i)]);
      expect(f.reports.sort()).toEqual(completed);
      expect(f.effects.wakes.map(w => w.threadId).sort()).toEqual(completed);
      expect(f.effects.applied).toHaveLength(0);
      expect(f.effects.created).toBe(0);
    };
    let done = false;
    const pending = trace().finally(() => { done = true; });
    void pending.catch(() => undefined);
    await drainSchedulerUntil(s, () => done);
    await pending;
  } finally {
    clock.restore();
  }
}

it("two recovery readers converge while the worker lookup is outstanding", async () => {
  await replay(fc.schedulerFor([2, 1, 3, 5, 4]), 1, 1, 2, -1);
});

it("models concurrent restart observations and expired proposals across clock jumps", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 5 }),
    fc.nat(5), fc.integer({ min: 1, max: 4 }), fc.constantFrom(-1, 0, 899_999, 900_000),
    (s, n, interrupted, viewers, jump) => replay(s, n, Math.min(n, interrupted), viewers, jump)),
  { numRuns: dstRunCount(8) });
});

it("does not return another owner's receipts after losing ownership during delivery", async () => {
  const f = await batch(1, 1);
  f.ports.resume = async () => { f.ports.owner = () => ({ instanceId: "other", machineId: "other" }); };
  expect(await f.operator.list()).toEqual([]);
  expect(f.reports).toEqual(["0"]);
});
