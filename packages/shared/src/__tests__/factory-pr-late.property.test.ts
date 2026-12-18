import fc from "fast-check";
import { expect, it } from "vitest";
import {
  carryBadgesAcrossRebase,
  deriveLocalPrePrPlan,
  factoryOpenPrAuthority,
  resolveEffectiveProjectWorkflow,
  type FactoryWorkflowCompletedStep,
  type FactoryWorkflowStep,
} from "../factory-workflow";

const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const policyKey = "policy";
const project = "directory:/fixture";
const git = {
  dirtyFiles: 0, untrackedFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0,
  unpushedCommits: 1, baseAheadCommitCount: 1, baseBehindCommitCount: 0, baseTipCommit: baseOid,
};
const ordered = ["commit", "prompt", "review", "rebase", "verify", "open_pr"] as const;
const steps: FactoryWorkflowStep[] = ordered.map((kind) => ({
  id: kind === "prompt" ? "investigate" : kind, kind, label: kind, gate: "auto",
}));
const receipts: FactoryWorkflowCompletedStep[] = steps.slice(1, -1).map(({ id }, at) => ({
  stepId: id, headOid, baseOid, policyKey, reviewedHeadOid: headOid, at,
  verification: { claimId: "claim", commands: [{ command: "pnpm lint", exitCode: 0, outputDigest: "d".repeat(64) }], signature: "c".repeat(64) },
}));

function next(done = receipts, agentRunning = false, summary = git) {
  const thread = {
    headOid, agentRunning, git: summary, review: { status: "clean" as const, open: 0, headOid, rounds: 0 },
    policyKey, workflowId: "pr-late",
  };
  return deriveLocalPrePrPlan(thread, steps, {
    threadId: "t", backend: "codex", workflowId: "pr-late", done, resumedGates: [], updatedAt: 42,
  }).plan.find((entry) => entry.status !== "done" && entry.status !== "skipped");
}

function late(override?: FactoryWorkflowStep[], repo?: FactoryWorkflowStep[]) {
  return resolveEffectiveProjectWorkflow(project, {
    assignments: { [project]: {
      workflowId: "pr-late", openPrAuthority: "auto_draft",
      ...(override ? { override: { steps: override, basedOnRevision: 1 } } : {}),
    } },
    workflows: [], snippets: [],
  }, repo && { steps: repo });
}

it("keeps the ordered PR Late checks even if an old override or repo asks to publish first", () => {
  const early = [steps[0]!, steps[5]!];
  for (const effective of [late(), late(early), late(undefined, early)]) {
    expect(effective.steps.map((step) => step.kind)).toEqual(ordered);
    expect(factoryOpenPrAuthority(effective.steps.at(-1))).toBe("ask");
    expect(effective.steps.at(-1)?.draft).toBe(false);
    expect(effective.steps[2]).toMatchObject({ resolveFindings: true, fixRounds: 2 });
  }
});

it("keeps an explicit Verify in other PR workflows", () => {
  const result = resolveEffectiveProjectWorkflow(project, {
    assignments: {}, workflows: [], snippets: [],
  }, { steps: [steps[4]!, steps[5]!] });
  expect(result.steps.map((step) => step.kind)).toEqual(["commit", "verify", "open_pr"]);
});

it("waits on a clean mid-turn checkpoint and requires real commits ahead of base", () => {
  expect(next(receipts, true)?.step.id).toBe("commit");
  expect(next(receipts, false, { ...git, baseAheadCommitCount: 0 })?.step.id).toBe("commit");
});

it("requires the refresh receipt even when cached tracking reports zero behind", () => {
  expect(next(receipts.filter((entry) => entry.stepId !== "rebase"))?.step.id).toBe("rebase");
});

it("does not use generic clean review, unsigned Verify or patch-equivalent badges as launch authority", () => {
  expect(next(receipts.filter((entry) => entry.stepId !== "review"))?.step.id).toBe("review");
  expect(next(receipts.map((entry) => ({ ...entry, verification: undefined })))?.step.id).toBe("verify");
  expect(carryBadgesAcrossRebase(receipts, headOid, "new", ["same"], ["same"])).toEqual(receipts);
});

it("stops at the first missing or stale exact receipt", () => {
  expect(next()?.step.id).toBe("open_pr");
  fc.assert(fc.property(fc.array(fc.constantFrom("ok", "missing", "headOid", "baseOid", "policyKey"), {
    minLength: 4, maxLength: 4,
  }), (states) => {
    const done = receipts.flatMap((receipt, index) => {
      const state = states[index]!;
      return state === "missing" ? [] : [state === "ok" ? receipt : { ...receipt, [state]: "old" }];
    });
    const gap = states.findIndex((state) => state !== "ok");
    expect(next(done)?.step.id).toBe(gap < 0 ? "open_pr" : receipts[gap]!.stepId);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 24) });
});

it("indexes completions once for many saved prompts", () => {
  let reads = 0;
  const prompts = Array.from({ length: 32 }, (_, i) => ({ ...steps[1]!, id: "prompt-" + i, badge: "OK" }));
  const done = prompts.map((prompt) => ({
    get stepId() { reads++; return prompt.id; },
    headOid, at: 0,
  }));
  const { badges } = deriveLocalPrePrPlan({
    headOid, agentRunning: false, git, review: { status: "none", open: 0, rounds: 0 },
  }, prompts, { threadId: "t", backend: "codex", workflowId: "custom", done, resumedGates: [], updatedAt: 1 });
  expect(badges).toHaveLength(prompts.length);
  expect(reads).toBeLessThanOrEqual(prompts.length);
});

it("preserves an operator prompt and extra checks without granting early draft or auto-commit", () => {
  const result = late([
    { ...steps[0]!, autoCommitIdleMin: 5 },
    { ...steps[5]!, draft: true },
    { ...steps[1]!, text: "Custom", when: "logic", enabled: false },
    { ...steps[1]!, id: "more", gate: "pause" },
    { ...steps[2]!, fixRounds: 1 },
  ]).steps;
  expect(result.map((step) => step.id)).toEqual(["commit", "investigate", "more", "review", "rebase", "verify", "open_pr"]);
  expect(result[0]?.autoCommitIdleMin).toBeNull();
  expect(result[1]).toMatchObject({ text: "Custom", enabled: true, when: "always" });
  expect(result[2]?.gate).toBe("pause");
  expect(result[3]?.fixRounds).toBe(1);
  expect(result[6]).toMatchObject({ draft: false, gate: "ask" });
});
