import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { factoryPrActionPrompt, type FactoryPrActionKind, type FactoryPrState } from "../factory-pr-next-action";
import {
  factoryBatchDispatchCopy,
  factoryPrActionCopy,
  formatFactoryThreadTargetLabel,
  type FactoryDispatchTarget,
} from "../prepare-for-merge";

/**
 * The rule: every Factory step says, before it is clicked, where it goes (a
 * new thread or the PR's thread, on which machine), whether anything may
 * push, and that nothing merges — and the effect line never promises
 * something the step does not do.
 */

const host = fc.constantFrom("Mac Studio", "Linux Outpost", "peer-7f3a");
const target: fc.Arbitrary<FactoryDispatchTarget> = fc.oneof(
  fc.constant({ kind: "new_thread" as const }),
  fc.option(host, { nil: undefined }).map((hostLabel) => ({
    kind: "thread" as const,
    ...(hostLabel ? { hostLabel } : {}),
  })),
);
const action = fc.constantFrom<FactoryPrActionKind>(
  "start_review", "fix_ci", "rebase", "fix_findings", "check_ci", "start_thread",
);
const PR = "https://github.com/northwind-labs/Aster/pull/5022";
const STATE: FactoryPrState = {
  open: true,
  headOid: "a".repeat(40),
  ci: "failed",
  failingChecks: ["unit"],
  conflicting: true,
  review: "open_findings",
  openFindings: 2,
  inMergeQueue: false,
  readyToLand: false,
  thread: { kind: "none", canStartThread: true },
};

describe("factoryPrActionCopy", () => {
  it("names where the step goes, whether it may push, and always says it never merges", () => {
    fc.assert(fc.property(action, target, (act, to) => {
      const copy = factoryPrActionCopy(act, "Label", to);
      const kinds = copy.effects.map((effect) => effect.kind);

      expect(copy.label).toBe("Label");
      // Where: the first fact, with the machine named.
      expect(kinds[0]).toBe("target");
      if (to.kind === "new_thread") {
        expect(copy.effects[0]!.text).toBe("Starts a new thread · new worktree · this machine");
        expect(copy.effects[0]!.icon).toBe("new_thread");
      } else {
        expect(copy.effects[0]!.text).toBe(`Its thread · ${to.hostLabel ?? "this machine"}`);
        expect(copy.effects[0]!.icon).toBe(to.hostLabel ? "peer" : "thread");
      }
      // A managed review never commits; every other step may push.
      expect(kinds.includes("writes")).toBe(act !== "start_review");
      expect(kinds.includes("read_only")).toBe(act === "start_review");
      expect(kinds.at(-1)).toBe("never_merges");
      expect(copy.effects.at(-1)!.text).toBe("Never merges");
      expect(new Set(kinds).size).toBe(kinds.length);
    }));
  });

  it("matches what the messages tell the agent", () => {
    // Oracle: the messages Factory actually sends.
    for (const act of ["fix_ci", "rebase", "fix_findings", "check_ci", "start_thread"] as const) {
      const prompt = factoryPrActionPrompt(act, PR, STATE);
      // Never merges: every message leaves the merge to the operator.
      expect(prompt).toContain("Leave the merge to me.");
      // May push: and only to the PR's own branch.
      expect(prompt).toMatch(/existing (PR )?branch|PR branch|Rebase the PR branch/);
      expect(prompt).not.toMatch(/merge_pull_request|auto-merge/);
    }
  });
});

describe("factoryBatchDispatchCopy", () => {
  it("counts where every selected PR goes and what it does", () => {
    const step = fc.record({ action, target });
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
      const copy = factoryBatchDispatchCopy(steps);
      expect(copy.label).toBe(`Send ${steps.length} next ${steps.length === 1 ? "step" : "steps"}`);
      const where = copy.effects[0]!;
      expect(where.kind).toBe("target");
      const existing = steps.filter((item) => item.target.kind === "thread");
      const remote = existing.filter((item) => item.target.kind === "thread" && item.target.hostLabel).length;
      const created = steps.length - existing.length;
      if (existing.length) expect(where.text).toContain(`${existing.length} existing thread`);
      if (remote) expect(where.text).toContain(`(${remote} on `);
      if (created) expect(where.text).toContain(`${created} new thread`);
      const kinds = copy.effects.map((effect) => effect.kind);
      expect(kinds.includes("writes")).toBe(steps.some((item) => item.action !== "start_review"));
      expect(copy.effects.at(-1)!.text).toBe("Never merges");
    }));
  });
});

describe("formatFactoryThreadTargetLabel", () => {
  it("says the thread, the machine and whether a turn is running there", () => {
    expect(formatFactoryThreadTargetLabel({ running: false })).toBe("Its thread · this machine");
    expect(formatFactoryThreadTargetLabel({ running: true })).toBe("Its thread · this machine · running");
    expect(formatFactoryThreadTargetLabel({ running: false, instanceId: "p", instanceLabel: "Mac Studio", peerStatus: "connected" }))
      .toBe("Its thread · Mac Studio");
    expect(formatFactoryThreadTargetLabel({ running: false, instanceId: "p", instanceLabel: "Mac Studio", peerStatus: "disconnected" }))
      .toBe("Offline · Mac Studio");
  });
});
