import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLaunchUxActionState,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { matchesLaunchUxRequest } from "../../renderer/src/features/factory/factory-launch-policy";

const oidArb = fc.stringMatching(/^[0-9a-f]{40}$/);

function makeItem(uxAction: FactoryLaunchUxActionState | undefined, overrides?: Partial<FactoryLocalItem>): FactoryLocalItem {
  const workflow = BUILTIN_FACTORY_WORKFLOWS.find((entry) => entry.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  const git = {
    dirtyFiles: 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
    untrackedFiles: 0,
    unpushedCommits: 1,
    baseTipCommit: uxAction?.baseOid ?? "b".repeat(40),
    baseAheadCommitCount: 1,
    baseBehindCommitCount: 0,
    isBehindBase: false,
    ...(overrides?.git ?? {}),
  };
  const review = { status: "none" as const, open: 0, rounds: 0 };
  const headOid = uxAction?.headOid ?? "a".repeat(40);
  const policyKey = uxAction?.policyKey ?? "policy-1";
  const { plan, badges } = deriveLocalPrePrPlan(
    {
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      policyKey,
      branchReady: true,
      headOid,
      agentRunning: overrides?.agentRunning ?? false,
      git,
      review,
    },
    workflow.steps,
  );
  const disposition = disposeLocalThread({
    plan,
    autopilotMode: "semi_auto",
    headOid,
    agentRunning: overrides?.agentRunning ?? false,
    uxAction,
  });
  return {
    key: "thread:codex:t1",
    projectKey: "directory:/repo",
    projectLabel: "repo",
    ownerProjectKey: "directory:/repo",
    backend: "codex",
    threadId: "t1",
    threadRef: "pwragent://thread/t1?backend=codex",
    title: "UX work",
    worktreePath: "/repo/wt",
    branch: "feat/ux",
    detached: false,
    baseBranch: "main",
    headOid,
    agentRunning: false,
    lastActivityAt: 100,
    git,
    review,
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    workflowName: workflow.name,
    policyKey,
    prMode: "late",
    plan,
    disposition,
    badges,
    ...(uxAction ? { uxAction } : {}),
    ...overrides,
  };
}

describe("Factory UX action invariants", () => {
  it("never accepts mismatched actions, changed heads, changed policies, peers, dirty trees, or pending states", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"start_design" | "restart_design" | "review_implementation" | "pending">(
          "start_design",
          "restart_design",
          "review_implementation",
          "pending",
        ),
        fc.constantFrom<"restart_baseline" | "start_design" | "review_implementation">(
          "restart_baseline",
          "start_design",
          "review_implementation",
        ),
        oidArb,
        oidArb,
        oidArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (kind, reqAction, headOid, baseOid, otherOid, isPeer, isDirty, mutateHead) => {
          const policyKey = "policy-alpha";
          const ux: FactoryLaunchUxActionState = {
            kind,
            policy: "auto",
            headOid,
            baseOid,
            policyKey,
            ...(kind === "restart_design" ? { restartBaselineOid: baseOid, preservedCommitCount: 1 } : {}),
            ...(kind === "review_implementation"
              ? { childThreadId: "child-1", designTurnId: "turn-1", designHeadOid: baseOid }
              : {}),
            explanation: "Explain UX state",
          };
          const item = makeItem(ux, {
            ...(isPeer ? { peer: { instanceId: "remote", instanceLabel: "Peer" } } : {}),
            ...(isDirty ? { git: { dirtyFiles: 1, dirtyAdditions: 1, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseTipCommit: baseOid, baseAheadCommitCount: 1 } } : {}),
          });
          const usedHead = mutateHead && otherOid !== headOid ? otherOid : headOid;
          const request: FactoryLaunchUxActionRequestPayload = reqAction === "restart_baseline"
            ? {
                action: "restart_baseline",
                projectKey: "directory:/repo",
                backend: "codex",
                threadId: "t1",
                restartConsent: { headOid: usedHead, baseOid, policyKey, baselineOid: baseOid },
              }
            : {
                action: reqAction,
                projectKey: "directory:/repo",
                backend: "codex",
                threadId: "t1",
                approval: {
                  headOid: usedHead,
                  baseOid,
                  policyKey,
                  ...(reqAction === "review_implementation"
                    ? { childThreadId: "child-1", designTurnId: "turn-1", designHeadOid: baseOid }
                    : {}),
                },
              };
          const expectedKindMatches =
            (reqAction === "restart_baseline" && kind === "restart_design")
            || (reqAction === "start_design" && kind === "start_design")
            || (reqAction === "review_implementation" && kind === "review_implementation");
          const expected = expectedKindMatches && !isPeer && !isDirty && usedHead === headOid;
          expect(matchesLaunchUxRequest(item, request)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("keeps pending UX runs and cleanly restarted baselines non-automatic in disposeLocalThread", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"pending" | "start_design">("pending", "start_design"),
        fc.boolean(),
        oidArb,
        oidArb,
        (kind, stalled, headOid, baseOid) => {
          const ux: FactoryLaunchUxActionState = {
            kind,
            policy: "required",
            headOid,
            baseOid,
            policyKey: "policy-1",
            ...(kind === "pending" ? { childThreadId: "child-1", stalled } : {}),
            explanation: "Waiting on UX",
          };
          const item = makeItem(ux, {
            git: {
              dirtyFiles: 0,
              dirtyAdditions: 0,
              dirtyDeletions: 0,
              untrackedFiles: 0,
              unpushedCommits: 0,
              baseTipCommit: baseOid,
              baseAheadCommitCount: 0,
              baseBehindCommitCount: 0,
              isBehindBase: false,
            },
          });
          expect(item.disposition.auto).toBe(false);
          if (kind === "pending") {
            // Only a live child may say "running". A stopped one waits for the operator.
            expect(item.disposition.pillKind).toBe(stalled ? "decision" : "running");
            expect(item.disposition.lane).toBe(stalled ? "needs_you" : "pre_pr");
          } else {
            expect(item.disposition.lane).toBe("needs_you");
            expect(item.disposition.pill).toBe("UX design");
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
