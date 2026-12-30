import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { drainSchedulerUntil } from "./helpers/dst-kit";
import { budgetMachine, DAY, HOUR, threadRef, type BudgetSettings } from "./helpers/factory-budget-machine";
import { openInMemoryStateDb } from "./sqlite-test-utils";

/**
 * Factory's daily budget while settings, launch turns, board reads, turns and
 * the clock interleave. Every place where production waits between reading a
 * setting and using it (policy, authority, setup) runs under `fc.scheduler`.
 */
type Limit = "setupUsd" | "machineUsd" | "fleetUsd" | "repositoryUsd";
type Action =
  | { kind: "limit"; which: Limit; usd: number | undefined }
  | { kind: "snapshot" }
  | { kind: "attach"; pr: number }
  | { kind: "reserve"; thread: string; usd: number }
  | { kind: "turn"; thread: string; usd: number }
  | { kind: "clock"; ms: number }
  | { kind: "deliver"; count: number };

const thread = fc.constantFrom("factory-1", "factory-2");
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant("limit" as const),
    which: fc.constantFrom<Limit>("setupUsd", "machineUsd", "fleetUsd", "repositoryUsd"),
    usd: fc.constantFrom<(number | undefined)[]>(undefined, 20, 40, 500) }),
  fc.constant({ kind: "snapshot" as const }),
  fc.record({ kind: fc.constant("attach" as const), pr: fc.integer({ min: 1, max: 2 }) }),
  fc.record({ kind: fc.constant("reserve" as const), thread: fc.oneof(thread, fc.constant("launch")), usd: fc.integer({ min: 1, max: 30 }) }),
  fc.record({ kind: fc.constant("turn" as const), thread, usd: fc.integer({ min: 1, max: 12 }) }),
  // Backward steps stand for a corrected wall clock.
  fc.record({ kind: fc.constant("clock" as const), ms: fc.constantFrom(-2 * HOUR, 60_000, 4 * HOUR, 23 * HOUR, DAY) }),
  fc.record({ kind: fc.constant("deliver" as const), count: fc.integer({ min: 1, max: 4 }) }),
);

const cents = (usd: number) => Math.round(usd * 100);
const day = (at: number) => Math.floor(at / DAY);

async function replay(s: fc.Scheduler, actions: Action[]) {
  const settings: BudgetSettings & { repositoryUsd?: number } = { setupUsd: 500, machineUsd: undefined };
  const repositoryReads: (number | undefined)[] = [];
  const m = budgetMachine(openInMemoryStateDb(), settings, async (label) => {
    if (label === "policy") repositoryReads.push(settings.repositoryUsd);
    await s.schedule(Promise.resolve(), label);
    // A thread is idle when a launch turn is reserved on it, so no other turn started in the same second.
    if (label === "setup") m.state.now += 2_000;
  });
  /** The lowest limit set, or PwrAgent's $60 where neither the repository nor the machine sets one. */
  const lowest = (repositoryUsd: number | undefined) => Math.min(
    settings.setupUsd || Infinity, settings.fleetUsd ?? Infinity,
    repositoryUsd === undefined && settings.machineUsd === undefined ? 60 : Math.min(repositoryUsd ?? Infinity, settings.machineUsd ?? Infinity),
  );
  const turns: { at: number; usd: number; thread: string }[] = [];
  const holds: { at: number; usd: number; thread: string }[] = [];
  const store = m.ledgerStore;
  const reserve = store.reserve.bind(store);
  store.reserve = (input) => {
    const before = m.today().usedUsd;
    reserve(input);
    // A reservation takes its whole amount from what is left. After the clock moves back, earlier turns on the
    // thread look later than it, so it can count as what paid for them. Their own cost is still counted.
    const reordered = turns.some((turn) => threadRef(turn.thread) === input.thread && turn.at >= m.state.now);
    const after = cents(m.today().usedUsd);
    if (reordered) expect(after).toBeGreaterThanOrEqual(cents(before));
    else expect(after).toBe(cents(before + input.reserved / 1_000_000));
    // The repository's file is only as new as the last read. The other limits apply at once.
    const { setupUsd = Infinity, machineUsd = Infinity, fleetUsd = Infinity } = settings;
    expect(m.today().usedUsd).toBeLessThanOrEqual(Math.min(setupUsd, machineUsd, fleetUsd));
  };
  const check = () => {
    const now = m.state.now;
    const today = (entries: typeof turns) => entries.filter((entry) => day(entry.at) === day(now));
    // Up to five minutes after a reservation, a turn can be the one it paid for.
    const paid = (turn: (typeof turns)[number]) => holds.some((hold) =>
      hold.thread === turn.thread && turn.at >= hold.at && turn.at <= hold.at + 5 * 60_000);
    const sum = (entries: typeof turns) => entries.reduce((total, { usd }) => total + usd, 0);
    const { usedUsd } = m.today();
    expect(cents(usedUsd)).toBeGreaterThanOrEqual(cents(Math.max(sum(today(holds)), sum(today(turns).filter((turn) => !paid(turn))))));
    expect(cents(usedUsd)).toBeLessThanOrEqual(cents(sum(today(holds)) + sum(today(turns))));
  };
  const pending = new Set<Promise<unknown>>();
  const start = (work: Promise<unknown>) => {
    const tracked: Promise<unknown> = work.finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  };
  const failures: unknown[] = [];
  try {
    for (const pr of [1, 2]) {
      const attached = start(m.attach(pr));
      await drainSchedulerUntil(s, () => pending.size === 0);
      await attached;
      m.bind(pr, "builder", "factory-" + pr);
    }
    for (const [step, next] of actions.entries()) {
      m.state.now += 10_000;
      if (next.kind === "limit") {
        settings[next.which] = next.usd;
        settings.markdown = settings.repositoryUsd === undefined ? undefined
          : `---\nautopilot:\n  daily_spend_usd: ${settings.repositoryUsd}\n---\n`;
      }
      if (next.kind === "snapshot") void start(m.snapshot().catch((error) => failures.push(error)));
      if (next.kind === "attach") void start(m.attach(next.pr).catch((error) => failures.push(error)));
      if (next.kind === "reserve") {
        void start(m.reserve(String(step), next.usd, next.thread).then(
          () => { holds.push({ at: m.state.now, usd: next.usd, thread: next.thread }); },
          (error: Error) => {
            if (!/daily limit|daily budget|spending is paused/.test(error.message)) failures.push(error);
          },
        ));
      }
      if (next.kind === "turn") {
        m.touch(Number(next.thread.slice(-1)));
        m.usage(next.thread, next.usd);
        turns.push({ at: m.state.now, usd: next.usd, thread: next.thread });
      }
      if (next.kind === "clock") m.state.now += next.ms;
      if (next.kind === "deliver") {
        for (let n = 0; n < next.count && s.count() > 0; n += 1) {
          await s.waitOne();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      check();
    }
    await drainSchedulerUntil(s, () => pending.size === 0);
    expect(failures).toEqual([]);
    check();
    // Whatever order the reads finished in, the gate uses the newest one and today's settings.
    expect(m.capUsd()).toBe(lowest(repositoryReads.at(-1)));
  } finally {
    m.db.close();
  }
}

describe("Factory daily budget under concurrent reads", () => {
  it("never admits past a limit, lets a reservation shrink, or restores an older limit", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(action, { minLength: 6, maxLength: 18, size: "max" }), replay),
      { numRuns: 5 });
  });
});
