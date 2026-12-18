import { afterEach, describe, expect, it, vi } from "vitest";
import {
  threadDependencyOperatorHeldIndexes,
  type ThreadDependency,
  type ThreadDependencyCondition,
} from "../thread-dependencies";

/*
 * The sidebar's Continue After chips, the owner's Waiting on you cards and
 * the row mark all ask which prerequisites hold on the operator, for every
 * active wait on each refresh. A wait has up to 16 prerequisites; matching
 * each to its evidence by `find` stringified 16 × 8.5 conditions per wait,
 * about 78k calls for 512 such waits (PR #5417's scaling audit).
 */

afterEach(() => vi.restoreAllMocks());

function wait(conditions: number, heldAt: number[]): ThreadDependency {
  const conds: ThreadDependencyCondition[] = Array.from({ length: conditions }, (_, index) =>
    ({ backend: "codex", threadId: `worker-${index}`, when: "marked_done" }));
  return {
    id: "wait", backend: "codex", threadId: "orchestrator", status: "waiting", mode: "all", onFailure: "notify",
    conditions: conds,
    evidence: conds.map((condition, index) => ({ condition, state: "waiting" as const, reason: "Waiting to be marked done", observedAt: 1,
      ...heldAt.includes(index) ? { hold: { note: "Waiting on you", blockedOn: "operator" as const, heldBy: "agent:x", heldAt: 1 } } : {} })),
    createdAt: 1, updatedAt: 1,
  };
}

describe("threadDependencyOperatorHeldIndexes", () => {
  it("does no per-condition matching for a wait that holds on no one", () => {
    const quiet = wait(16, []);
    const stringify = vi.spyOn(JSON, "stringify");
    expect(threadDependencyOperatorHeldIndexes(quiet)).toEqual([]);
    expect(stringify).not.toHaveBeenCalled();
  });

  it("matches a held wait's conditions in linear work", () => {
    const held = wait(16, [3, 15]);
    const stringify = vi.spyOn(JSON, "stringify");
    expect(threadDependencyOperatorHeldIndexes(held)).toEqual([3, 15]);
    // One key per evidence entry and one per condition.
    expect(stringify.mock.calls.length).toBeLessThanOrEqual(2 * 16);
  });

  it("names only open, waiting prerequisites held on the operator", () => {
    const mixed = wait(3, [0, 1, 2]);
    mixed.evidence[1] = { ...mixed.evidence[1]!, state: "satisfied" };
    mixed.evidence[2] = { ...mixed.evidence[2]!, hold: { ...mixed.evidence[2]!.hold!, blockedOn: undefined } };
    expect(threadDependencyOperatorHeldIndexes(mixed)).toEqual([0]);
    expect(threadDependencyOperatorHeldIndexes({ ...mixed, status: "ready" })).toEqual([]);
  });
});
