import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadStartupStage, ThreadStartupStageId } from "../contracts/agent";
import {
  applySetupProgressToStartupStages,
  changeThreadStartupStage,
  newerThreadStartupStages,
  settleThreadStartupStages,
  threadStartupStagesProgress,
} from "../thread-startup-stages";

const stageId = fc.constantFrom<ThreadStartupStageId>("worktree", "setup", "provider");

// Owner times can repeat or step backwards (setup events carry the command's
// own start), so the generator allows any order.
const step = fc.oneof(
  fc.record({
    kind: fc.constant("change" as const),
    id: stageId,
    change: fc.constantFrom("begin" as const, "end" as const, "fail" as const, "skip" as const),
    at: fc.integer({ min: 0, max: 10_000 }),
  }),
  fc.record({
    kind: fc.constant("setup" as const),
    phase: fc.constantFrom("started" as const, "stdout" as const, "stderr" as const, "completed" as const, "failed" as const),
    at: fc.integer({ min: 0, max: 10_000 }),
    startedAt: fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: undefined }),
    durationMs: fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("settle" as const),
    at: fc.integer({ min: 0, max: 10_000 }),
    outcome: fc.constantFrom(undefined, "failed" as const, "cancelled" as const),
  }),
);

function expectWellFormed(stages: readonly ThreadStartupStage[]): void {
  const ids = stages.map((stage) => stage.id);
  expect(new Set(ids).size).toBe(ids.length);
  const running = stages.filter((stage) => stage.endedAt === undefined);
  expect(running.length).toBeLessThanOrEqual(1);
  if (running.length) expect(stages.at(-1)).toBe(running[0]);
  for (const [index, stage] of stages.entries()) {
    if (stage.endedAt !== undefined) expect(stage.endedAt).toBeGreaterThanOrEqual(stage.startedAt);
    else expect(stage.outcome).toBeUndefined();
    const next = stages[index + 1];
    // A step begins no earlier than the one before it ended.
    if (next) expect(next.startedAt).toBeGreaterThanOrEqual(stage.endedAt ?? Number.POSITIVE_INFINITY);
  }
}

describe("thread startup stages", () => {
  it("keeps each step once, in order, with at most one running and none ending before it began", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 24 }), (steps) => {
      let stages: ThreadStartupStage[] = [];
      for (const next of steps) {
        const before = stages;
        stages = next.kind === "change"
          ? changeThreadStartupStage(stages, next.id, next.change, next.at)
          : next.kind === "setup"
            ? applySetupProgressToStartupStages(stages, next)
            : settleThreadStartupStages(stages, next.at, next.outcome);
        expectWellFormed(stages);
        // Every change that does something moves the start forward, so a
        // viewer can always tell the later of two reports.
        const changed = JSON.stringify(stages) !== JSON.stringify(before);
        expect(threadStartupStagesProgress(stages) > threadStartupStagesProgress(before)).toBe(changed);
      }
    }), { numRuns: 100 });
  });

  it("keeps the furthest reported steps whatever order the reports arrive in", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 16 }), fc.integer({ min: 0, max: 1_000 }), (steps, seed) => {
      const reports: ThreadStartupStage[][] = [];
      let stages: ThreadStartupStage[] = [];
      for (const next of steps) {
        stages = next.kind === "change"
          ? changeThreadStartupStage(stages, next.id, next.change, next.at)
          : next.kind === "setup"
            ? applySetupProgressToStartupStages(stages, next)
            : settleThreadStartupStages(stages, next.at, next.outcome);
        reports.push(stages);
      }
      const delivered = [...reports].sort((left, right) =>
        ((reports.indexOf(left) * 7919 + seed) % 97) - ((reports.indexOf(right) * 7919 + seed) % 97));
      const kept = delivered.reduce<ThreadStartupStage[] | undefined>(newerThreadStartupStages, undefined);
      expect(kept ?? []).toEqual(reports.at(-1) ?? []);
    }), { numRuns: 100 });
  });

  it("times the report's worktree, setup and provider steps from the owner's clock", () => {
    // 21:01:21.820 worktree start; setup 29.375 for 6.563s; thread 35.940.
    let stages = changeThreadStartupStage([], "worktree", "begin", 21_820);
    stages = changeThreadStartupStage(stages, "worktree", "end", 29_208);
    stages = applySetupProgressToStartupStages(stages, { phase: "started", at: 29_380, startedAt: 29_375 });
    stages = applySetupProgressToStartupStages(stages, { phase: "completed", at: 35_938, startedAt: 29_375, durationMs: 6_563 });
    stages = changeThreadStartupStage(stages, "provider", "begin", 35_939);
    stages = settleThreadStartupStages(stages, 35_940);
    expect(stages).toEqual([
      { id: "worktree", startedAt: 21_820, endedAt: 29_208 },
      { id: "setup", startedAt: 29_375, endedAt: 35_938 },
      { id: "provider", startedAt: 35_939, endedAt: 35_940 },
    ]);
  });

  it("begins the setup step from output when its start event was missed", () => {
    const stages = applySetupProgressToStartupStages(
      changeThreadStartupStage([], "worktree", "begin", 100),
      { phase: "failed", at: 900, durationMs: 300 },
    );
    expect(stages).toEqual([
      { id: "worktree", startedAt: 100, endedAt: 600 },
      { id: "setup", startedAt: 600, endedAt: 900, outcome: "failed" },
    ]);
  });

  it("skips a worktree step when the request fell back to the checkout", () => {
    const stages = changeThreadStartupStage(
      changeThreadStartupStage([], "worktree", "begin", 1),
      "worktree", "skip", 2,
    );
    expect(stages).toEqual([{ id: "worktree", startedAt: 1, endedAt: 2, outcome: "skipped" }]);
  });
});
