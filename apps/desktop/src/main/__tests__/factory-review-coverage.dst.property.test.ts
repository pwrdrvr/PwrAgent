import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  SqliteFactoryReviewCoverageStore,
  type FactoryReviewCoverageVerdictRow,
} from "@pwragent/sqlite-storage/factory-review-coverage-store";
import type { FactoryReviewCoverageRuntime, ReviewCoveragePostReviewTurn } from "../factory/factory-review-coverage-runtime";
import { StateDb } from "../state/state-db";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";

/**
 * Processes that share a profile database but nothing else. Each has its own
 * module graph (so its own start counter), its own connection and its own
 * possibly stale thread cursor. The scheduler orders every await.
 *
 * Promises:
 * 1. The stored row is never one that a refused or replaced answer outranks:
 *    a later millisecond wins, and within one, added turns win.
 * 2. When the store refuses an answer because newer evidence was judged, its
 *    caller sees the newer evidence, not the refused verdict.
 * 3. One ask commits at most one row, and a PR keeps one row.
 */
type Op = { steps: number } & (
  | { kind: "evaluate"; process: number; readOnly: boolean; stale: boolean }
  | { kind: "repair" }
  | { kind: "tick"; ms: number }
);

const PROCESSES = 3;
// How many awaits settle before the operation. Without it, every operation
// lands before the first evaluation has read any evidence.
const steps = fc.integer({ min: 0, max: 5 });
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("evaluate" as const), steps, process: fc.nat({ max: PROCESSES - 1 }),
    readOnly: fc.nat({ max: 3 }).map((value) => value === 0), stale: fc.boolean(),
  }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("repair" as const), steps }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("tick" as const), steps, ms: fc.integer({ min: 1, max: 3 }) }) },
);

type Runtime = typeof FactoryReviewCoverageRuntime;
const processes: Array<{ Runtime: Runtime; store: SqliteFactoryReviewCoverageStore }> = [];
const databases: StateDb[] = [];
let dir: string;
let run = 0;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "review-dst-"));
  for (let index = 0; index < PROCESSES; index += 1) {
    vi.resetModules();
    const module = await import("../factory/factory-review-coverage-runtime");
    const db = StateDb.open(path.join(dir, "state.db"));
    databases.push(db);
    processes.push({ Runtime: module.FactoryReviewCoverageRuntime, store: new SqliteFactoryReviewCoverageStore(db) });
  }
});

afterAll(async () => {
  for (const db of databases) db.close();
  await rm(dir, { recursive: true, force: true });
});

const FILE = "apps/desktop/src/main/factory/factory-board-loader.ts";
const DELTA = {
  files: [{ path: FILE, added: 12, deleted: 3 }], reviewedFootprint: [FILE], mergeBase: "e".repeat(40), interdiff: [],
};
const REQUEST = {
  projectDir: "/example",
  currentHead: "b".repeat(40),
  anchor: { reviewId: "r", reviewedHead: "a".repeat(40), settled: true, openFindings: 0, createdAt: 1, findings: [] },
  threads: [],
  waitForModel: true,
};
const modelAnswer = (matches: boolean) => ({
  coverage: "covered", dominant_change: "review_finding_fix", residual_risk: "medium", narrative_matches_diff: matches,
});

async function replay(scheduler: fc.Scheduler, ops: readonly Op[], answers: readonly boolean[]): Promise<void> {
  run += 1;
  const prKey = `example#${run}`;
  const world = { now: run * 1_000_000, turns: [] as ReviewCoveragePostReviewTurn[], asks: 0 };
  const seen = processes.map(() => 0);
  const attempts: Array<{ process: number; row: FactoryReviewCoverageVerdictRow; stored: boolean }> = [];
  const step = <T>(value: () => T): Promise<T> => scheduler.schedule(Promise.resolve()).then(value);

  const runtimes = processes.map(({ Runtime, store }, process) => new Runtime({
      now: () => world.now,
      operatorRequiresExactHead: () => false,
      readDelta: () => step(() => DELTA),
      readPostReviewTurns: () => step(() => [...world.turns]),
      resolveDecisionPort: () => step(() => ({
        label: "model",
        ask: () => {
          const answer = answers[world.asks % answers.length]!;
          world.asks += 1;
          return step(() => modelAnswer(answer));
        },
      })),
      verdicts: {
        read: (key, cacheKey) => store.read(key, cacheKey),
        record: (row) => {
          const stored = store.record(row);
          attempts.push({ process, row, stored });
          return stored;
        },
      },
    }));
  const durable = () => databases[0]!.raw.prepare(
    "SELECT cache_key AS cacheKey, judged_at AS judgedAt, verdict FROM factory_review_coverage_verdicts WHERE pr_key = ?",
  ).all(prKey) as Array<Pick<FactoryReviewCoverageVerdictRow, "cacheKey" | "judgedAt" | "verdict">>;

  const pending: Array<Promise<void>> = [];
  for (const entry of ops) {
    // Yield first, so work started by the last operation is on the scheduler.
    for (let index = 0; index < entry.steps; index += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (scheduler.count() > 0) await scheduler.waitOne();
    }
    if (entry.kind === "repair") {
      world.turns.push({ request: `Fix case ${world.turns.length}`, outcome: "Changed the condition" });
    } else if (entry.kind === "tick") {
      world.now += entry.ms;
    } else {
      const before = attempts.length;
      if (!entry.stale) seen[entry.process] = world.turns.length;
      const result = runtimes[entry.process]!.evaluate({
        ...REQUEST, prKey, readOnly: entry.readOnly, turnCursor: String(seen[entry.process]),
      });
      const settled = result.then((summary) => {
        // Promise 2. Every approval so far predates the repair that the
        // stored row rejected, and this process had its own refused.
        const [row] = durable();
        const approvals = attempts.filter((attempt) => attempt.row.verdict === "covered");
        const refused = attempts.slice(before).some((attempt) =>
          attempt.process === entry.process && !attempt.stored && attempt.row.verdict === "covered"
        );
        if (row?.verdict !== "needs_review" || !refused) return;
        if (!approvals.every((attempt) => row.cacheKey.startsWith(attempt.row.cacheKey + ":"))) return;
        expect({ process: entry.process, verdict: summary.verdict }).toEqual({ process: entry.process, verdict: "needs_review" });
      });
      // Observed through Promise.all below, which starts after the last operation.
      settled.catch(() => undefined);
      pending.push(settled);
    }
  }
  let done = false;
  const all = Promise.all(pending).finally(() => { done = true; });
  all.catch(() => undefined);
  await drainSchedulerUntil(scheduler, () => done, 2_000);
  await all;

  const rows = durable();
  expect(rows.length).toBeLessThanOrEqual(1);
  expect(attempts.length).toBeLessThanOrEqual(world.asks);
  for (const { row } of attempts) {
    const kept = rows[0]!;
    if (row.cacheKey === kept.cacheKey) continue;
    const later = Math.trunc(row.judgedAt) > Math.trunc(kept.judgedAt);
    const extended = Math.trunc(row.judgedAt) === Math.trunc(kept.judgedAt) && row.cacheKey.startsWith(kept.cacheKey + ":");
    expect({ later, extended, lost: row, kept }).toMatchObject({ later: false, extended: false });
  }
}

// Real SQL keeps this at five runs in CI. Raise it locally to search: a few
// hundred reach a refused approval, which the named tests below pin.
it("keeps the newest evidence across processes in every completion order", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(op, { minLength: 3, maxLength: 24, size: "max" }),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
    replay,
  ), { numRuns: 5 });
});

it("shows newer evidence to the caller whose late approval was refused", async () => {
  const world = { now: 1_000, turns: [] as ReviewCoveragePostReviewTurn[], reads: 0, asks: 0 };
  const start = (index: number, answer: Promise<boolean>) => new processes[index]!.Runtime({
    now: () => world.now,
    verdicts: processes[index]!.store,
    operatorRequiresExactHead: () => false,
    readDelta: async () => DELTA,
    readPostReviewTurns: async () => { world.reads += 1; return [...world.turns]; },
    resolveDecisionPort: async () => ({
      label: "model",
      ask: async () => {
        world.asks += 1;
        return modelAnswer(await answer);
      },
    }),
  }).evaluate({ ...REQUEST, prKey: "example#late" });
  const approval = Promise.withResolvers<boolean>();
  const late = start(0, approval.promise);
  await new Promise<void>((resolve) => setImmediate(resolve));
  world.turns.push({ request: "Fix the guard", outcome: "Changed the condition" });
  world.now += 1;
  expect((await start(1, Promise.resolve(false))).reasonCode).toBe("decision_model_rejected");
  approval.resolve(true);
  expect((await late).reasonCode).toBe("decision_model_rejected");
  // One more history read, and no more model calls.
  expect({ asks: world.asks, reads: world.reads }).toEqual({ asks: 2, reads: 3 });
});

it("stores newer evidence after the wall clock moves away from the performance clock", async () => {
  const clock = createSimulatedClock(Date.now());
  try {
    const make = (index: number) => new processes[index]!.Runtime({
      verdicts: processes[index]!.store,
      operatorRequiresExactHead: () => false,
      readDelta: async () => DELTA,
      resolveDecisionPort: async () => ({
        label: "model",
        ask: async () => modelAnswer(true),
      }),
    });
    const read = (index: number, head: string, readOnly = false) => make(index).evaluate({
      ...REQUEST, prKey: "example#clock", currentHead: head.repeat(40), readOnly,
    });
    // Linux suspended for eight hours, so this process's performance clock is
    // behind. One started afterwards stored the PR's row.
    clock.jump(8 * 60 * 60_000);
    processes[0]!.store.record({
      prKey: "example#clock", headOid: "b".repeat(40), cacheKey: "rc:old", verdict: "covered",
      reasonCode: "decision_model_covered", reason: "test", judgedAt: Date.now(),
    });
    clock.advance(60_000);
    await read(1, "c");
    expect((await read(2, "c", true)).reasonCode).toBe("decision_model_covered");
  } finally {
    clock.restore();
  }
});
