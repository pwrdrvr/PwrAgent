import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_INSPECT_COPY,
  assessmentMessage,
  factoryBatchDispatchCopy,
  factoryDispatchCopy,
  formatFactoryThreadTargetLabel,
  preparationMessage,
  type FactoryDispatchAction,
  type FactoryDispatchTarget,
} from "../prepare-for-merge";

/**
 * The rule: every Factory action button says, before it is clicked, where it
 * goes (a new thread or the PR's thread, on which machine), whether the agent
 * may push, and that nothing merges — and the effect line never promises
 * something the prompt does not tell the agent.
 */

const host = fc.constantFrom("Mac Studio", "Linux Outpost", "peer-7f3a");
const target: fc.Arbitrary<FactoryDispatchTarget> = fc.oneof(
  fc.constant({ kind: "new_thread" as const }),
  fc.record({
    kind: fc.constant("thread" as const),
    hostLabel: fc.option(host, { nil: undefined }),
    self: fc.option(fc.boolean(), { nil: undefined }),
  }).map((value) => ({
    kind: value.kind,
    ...(value.hostLabel ? { hostLabel: value.hostLabel } : {}),
    ...(value.self ? { self: true } : {}),
  })),
);
const action = fc.constantFrom<FactoryDispatchAction>("prepare", "assess");
const PR = "https://github.com/northwind-labs/Aster/pull/5022";

describe("factoryDispatchCopy", () => {
  it("names the verb and where it goes, and always says it never merges", () => {
    fc.assert(fc.property(action, target, (act, to) => {
      const copy = factoryDispatchCopy(act, to);
      const kinds = copy.effects.map((effect) => effect.kind);
      const text = copy.effects.map((effect) => effect.text).join(" | ");

      expect(copy.label).not.toMatch(/final merge|#\d/);
      expect(copy.label.startsWith(act === "prepare" ? "Make merge-ready " : "Read-only review ")).toBe(true);
      expect(copy.label.includes("new thread")).toBe(to.kind === "new_thread");
      if (to.kind === "thread" && to.hostLabel && !to.self) expect(copy.label.endsWith(` on ${to.hostLabel}`)).toBe(true);
      if (to.kind === "thread" && !to.hostLabel && !to.self) expect(copy.label.endsWith(" in thread")).toBe(true);
      if (to.kind === "thread" && to.self) expect(copy.label.endsWith("in this thread")).toBe(true);

      // Where: the first fact, with the machine named.
      expect(kinds[0]).toBe("target");
      if (to.kind === "new_thread") {
        expect(copy.effects[0]!.text).toBe("Starts a new thread · new worktree · this machine");
        expect(copy.effects[0]!.icon).toBe("new_thread");
      } else {
        expect(copy.effects[0]!.text).toMatch(/^Messages (its|this) thread · /);
        expect(copy.effects[0]!.text.endsWith(to.hostLabel ?? "this machine")).toBe(true);
        expect(copy.effects[0]!.icon).toBe(to.hostLabel ? "peer" : "thread");
      }

      // Writes vs read-only are exclusive, and the last fact is always the merge.
      expect(kinds.includes("writes")).toBe(act === "prepare");
      expect(kinds.includes("read_only")).toBe(act === "assess");
      expect(kinds.at(-1)).toBe("never_merges");
      expect(copy.effects.at(-1)!.text).toBe("Never merges");
      expect(new Set(kinds).size).toBe(kinds.length);
      expect(text).not.toMatch(/\bmerges? (the|this) PR\b/i);
    }));
  });

  it("matches what the prompts tell the agent", () => {
    // Oracle: the messages Factory actually sends.
    const prepare = preparationMessage(PR, "Cover the retry path");
    const assess = assessmentMessage(PR);

    // Never merges: both leave the merge to the operator.
    expect(prepare).toMatch(/Leave the merge and any auto-merge enrollment to me/);
    expect(assess).toMatch(/leave fixes and the final merge decision to me/);
    // Prepare may push to the PR branch and raises a merge to-do.
    expect(prepare).toMatch(/Apply fixes to the existing PR branch/);
    expect(prepare).toMatch(/action\.type=merge_pull_request/);
    expect(factoryDispatchCopy("prepare", { kind: "thread" }).effects.map((effect) => effect.text))
      .toEqual(expect.arrayContaining(["May commit & push to the PR branch", "Raises a merge to-do"]));
    // Review is read-only and reports in the thread.
    expect(assess).toMatch(/Keep this pass read-only/);
    expect(assess).toMatch(/in this thread/);
    expect(assess).not.toMatch(/push|Apply fixes/);
    expect(factoryDispatchCopy("assess", { kind: "thread" }).effects.map((effect) => effect.text))
      .toEqual(expect.arrayContaining(["Read-only · no commits", "Reports risk in the thread"]));
  });

  it("keeps the local read honest: no agent, no change", () => {
    expect(FACTORY_INSPECT_COPY.label).toBe("Read checks & risk here");
    expect(FACTORY_INSPECT_COPY.effects.map((effect) => effect.kind)).not.toContain("writes");
  });
});

describe("factoryBatchDispatchCopy", () => {
  it("counts where every selected PR goes", () => {
    fc.assert(fc.property(fc.array(target, { minLength: 1, maxLength: 12 }), (targets) => {
      const copy = factoryBatchDispatchCopy(targets);
      expect(copy.label).toBe(`Make ${targets.length} merge-ready`);
      const where = copy.effects[0]!;
      expect(where.kind).toBe("target");
      const existing = targets.filter((to) => to.kind === "thread");
      const remote = existing.filter((to) => to.kind === "thread" && to.hostLabel).length;
      const created = targets.length - existing.length;
      if (existing.length) expect(where.text).toContain(`${existing.length} existing thread`);
      if (remote) expect(where.text).toContain(`(${remote} on `);
      if (created) expect(where.text).toContain(`${created} new thread`);
      expect(copy.effects.at(-1)!.text).toBe("Never merges");
    }));
  });
});

describe("formatFactoryThreadTargetLabel", () => {
  it("says the action, the machine and whether the message queues behind a live turn", () => {
    expect(formatFactoryThreadTargetLabel({ running: false })).toBe("Messages its thread · this machine");
    expect(formatFactoryThreadTargetLabel({ running: true })).toBe("Messages its thread · this machine · running");
    expect(formatFactoryThreadTargetLabel({ running: false, instanceId: "p", instanceLabel: "Mac Studio", peerStatus: "connected" }))
      .toBe("Messages its thread · Mac Studio");
    expect(formatFactoryThreadTargetLabel({ running: false, instanceId: "p", instanceLabel: "Mac Studio", peerStatus: "disconnected" }))
      .toBe("Offline · Mac Studio");
  });
});
