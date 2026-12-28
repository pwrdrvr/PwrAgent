import fc from "fast-check";
import { expect, it } from "vitest";
import { collectFactoryLocalPrStates } from "../factory/factory-local-pr-state";
import {
  FactoryReviewCoverageRuntime,
  type ReviewCoveragePostReviewTurn,
} from "../factory/factory-review-coverage-runtime";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const request = {
  prKey: "github.com/example/repo#1",
  currentHead: "b".repeat(40),
  projectDir: "/repo",
  baseSha: "c".repeat(40),
  threads: [{ backend: "codex" as const, threadId: "writer" }],
  anchor: { reviewId: "r", reviewedHead: "a".repeat(40), createdAt: 1, settled: true, openFindings: 0, findings: [] },
  waitForModel: true,
};
const status = { request: "Check CI", outcome: "All checks passed." };
const fix = { request: "Fix the review finding", outcome: "Guarded the missing value." };

function fixture(scheduler?: fc.Scheduler) {
  let turns: ReviewCoveragePostReviewTurn[] = [];
  const counts = { asks: 0, reads: 0, git: 0 };
  const inputs: unknown[] = [];
  const step = <T>(value: T) => scheduler?.schedule(Promise.resolve(value)) ?? Promise.resolve(value);
  const runtime = new FactoryReviewCoverageRuntime({
    operatorRequiresExactHead: () => false,
    readDelta: () => {
      counts.git++;
      return step({
        files: [{ path: "app.ts", added: 1, deleted: 0 }],
        reviewedFootprint: ["app.ts"], interdiff: [], mergeBase: request.baseSha,
      });
    },
    readPostReviewTurns: () => {
      counts.reads++;
      return step(turns);
    },
    resolveDecisionPort: () => step({
      label: "oracle",
      ask(input: unknown) {
        inputs.push(input);
        return step({
          coverage: "covered", dominant_change: "review_finding_fix", residual_risk: "medium",
          narrative_matches_diff: ++counts.asks === 1,
        });
      },
    }),
  });
  return { runtime, inputs, counts, setTurns: (value: typeof turns) => { turns = value; } };
}

it("never re-asks identical inputs when only updatedAt or the target tip advances", async () => {
  const { runtime, inputs } = fixture();
  const first = await runtime.evaluate({ ...request, turnCursor: "1798396718000" });
  const next = await runtime.evaluate({ ...request, turnCursor: "1798397385000" });
  await runtime.evaluate({ ...request, baseSha: "d".repeat(40), turnCursor: "1798397385000" });
  expect(new Set(inputs.map((input) => JSON.stringify(input))).size).toBe(1);
  expect.soft(inputs).toHaveLength(1);
  expect(next).toEqual(first);
});

it("shares one answer for concurrent status reads, but invalidates on substantive evidence", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async (scheduler) => {
    const { runtime, counts, setTurns } = fixture(scheduler);
    const read = (turnCursor: string) => runtime.evaluate({ ...request, turnCursor });
    const a = read("1");
    setTurns([status]);
    const b = read("2");
    let done = false;
    const results = Promise.all([a, b]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect((await results).map((v) => v.verdict)).toEqual(["covered", "covered"]);
    setTurns([status, fix]);
    done = false;
    const changed = read("3").finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect((await changed).verdict).toBe("needs_review");
    expect(counts.asks).toBe(2);
  }), { numRuns: dstRunCount(5) });
});

it.each([4, 8, 16])("bounds status evidence work across %i turns and duplicate readers", async (n) => {
  const { runtime, counts, setTurns } = fixture();
  for (let i = 1; i <= n; i++) {
    setTurns([fix, ...Array.from({ length: i }, () => status)]);
    await Promise.all(Array.from({ length: 4 }, () => runtime.evaluate({ ...request, turnCursor: String(i) })));
  }
  expect(counts).toEqual({ git: 1, reads: n, asks: 1 });
});

it.each([4, 8, 16])("checks %i explicit observers once across a PR page and protects writers", async (n) => {
  const observers = Array.from({ length: n }, (_, i) => "codex:observer-" + i);
  const prs = Array.from({ length: n }, (_, i) => ({ number: i + 1 }));
  let repairs = 0;
  const states = await collectFactoryLocalPrStates({ host: "github.com", owner: "example", name: "repo" }, prs, 1, {
    linkedThreadKeys: (key) => new Set([...observers, key.endsWith("#1") ? "codex:author" : "codex:idle",
      ...(key.endsWith("#2") ? ["codex:repair"] : [])]),
    isArchived: () => false,
    hasActiveTurn: ({ threadId }) => threadId !== "idle",
    activeTurnId: ({ threadId }) => threadId === "idle" ? undefined : "active",
    isObserver: (_key: string, threadKey: string) => threadKey !== "codex:author" && threadKey !== "codex:idle",
    repairActive: async ({ threadId }: { threadId: string }) => {
      repairs++;
      return threadId === "repair";
    },
    readOverlays: async () => ({}),
    liveReviews: () => [],
    iterateThreadReviews: () => [],
  });
  expect(prs.map(({ number }) => states.get(number)?.agentRunning)).toEqual(prs.map(({ number }) => number <= 2));
  expect(repairs).toBe(n + 1);
});

it("keeps a replacement repair active across an asynchronous watch check", async () => {
  let turn = "watch";
  const states = await collectFactoryLocalPrStates({ host: "github.com", owner: "example", name: "repo" }, [{ number: 1 }], 1, {
    linkedThreadKeys: () => new Set(["codex:coordinator"]),
    isArchived: () => false,
    hasActiveTurn: () => true,
    activeTurnId: () => turn,
    isObserver: () => true,
    repairActive: async () => {
      turn = "repair";
      return false;
    },
    readOverlays: async () => ({}),
    liveReviews: () => [],
    iterateThreadReviews: () => [],
  });
  expect(states.get(1)?.agentRunning).toBe(true);
});
